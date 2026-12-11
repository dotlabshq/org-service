import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { auditOf, requireAuth } from '../lib/auth.js'
import { actingPerson } from '../lib/acting.js'
import { StoreError, type Store } from '../store.js'
import { refuseServiceCall } from '../lib/service-callers.js'
import type { Role, ScopeRow } from '@baseworks/org'

const slug = z.string().min(1).regex(/^[a-z0-9-]+$/)
const body = z.object({ name: z.string().min(1), slug: slug.optional() })
const patchBody = z.object({ name: z.string().min(1).optional(), slug: slug.optional(), is_default: z.boolean().optional() })

function fail(err: unknown): never {
  if (err instanceof StoreError) throw err
  throw new StoreError(500, 'internal', (err as Error).message)
}

/** Workspace / project / environment — one scope aggregate, three nested levels. */
export function scopesRouter(store: Store) {
  const app = new Hono()
  app.use('*', requireAuth)
  // Who acts here: the person behind the token, a signed-in one for every write.
  for (const path of ['/orgs/*']) app.use(path, actingPerson(store))

  async function orgCtx(orgRef: string, userId: string): Promise<{ org_id: string; role: Role }> {
    const row = await store.orgRowByRef(orgRef)
    if (!row) throw new StoreError(404, 'not_found')
    const role = await store.roleOf(row.id, userId)
    if (!role) throw new StoreError(404, 'not_found')
    return { org_id: row.id, role }
  }
  const canWrite = (r: Role) => r !== 'viewer'
  const canDelete = (r: Role) => r === 'owner' || r === 'admin'

  async function resolve(orgId: string, kind: ScopeRow['kind'], parentId: string, ref: string): Promise<ScopeRow> {
    const row = await store.scopeByRef(orgId, kind, parentId, ref)
    if (!row) throw new StoreError(404, 'not_found')
    return row
  }

  // ── any scope, by what names it from outside ──────────────────────────────

  /**
   * A scope anywhere in the org by its short id (or id). The one lookup a
   * caller that holds only `X-Flect-Scope` needs: no path to the scope, just
   * its name. Members only; a stranger gets 404, as everywhere here.
   *
   * A service token may read it too, on the same basis as `GET /orgs/:ref`: a
   * trusted caller that has done its own authorisation. The broker uses this
   * to check that the scope a runtime token was bound to still belongs to the
   * token's org before it hands out credentials.
   */
  app.get('/orgs/:orgRef/scopes/:ref', async (c) => {
    const auth = c.get('auth')
    // Which services (ADR 0013 D6): the flect broker; others logged, refused under enforcement.
    const refused = refuseServiceCall(c, 'scope.read')
    if (refused) return refused
    const orgId =
      auth.token_type === 'service'
        ? (await store.orgRowByRef(c.req.param('orgRef')))?.id
        : (await orgCtx(c.req.param('orgRef'), auth.user_id)).org_id
    if (!orgId) throw new StoreError(404, 'not_found')
    const row = await store.scopeInOrgByRef(orgId, c.req.param('ref'))
    if (!row) throw new StoreError(404, 'not_found')
    return c.json({ scope: store.toScope(row) })
  })

  // ── workspaces ───────────────────────────────────────────────────────────────

  app.get('/orgs/:orgRef/workspaces', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await orgCtx(c.req.param('orgRef'), auth.user_id)
    return c.json({ workspaces: await store.listScopes(orgId, 'workspace', orgId) })
  })

  app.post('/orgs/:orgRef/workspaces', zValidator('json', body), async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, role } = await orgCtx(c.req.param('orgRef'), auth.user_id)
    if (!canWrite(role)) return c.json({ error: 'forbidden' }, 403)
    const input = c.req.valid('json')
    const workspace = await store.createScope({ org_id: orgId, kind: 'workspace', parent_id: orgId, name: input.name, slug: input.slug, provision: true }, auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ workspace }, 201)
  })

  app.get('/orgs/:orgRef/workspaces/:wsRef', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await orgCtx(c.req.param('orgRef'), auth.user_id)
    const ws = await resolve(orgId, 'workspace', orgId, c.req.param('wsRef'))
    return c.json({ workspace: store.toScope(ws) })
  })

  app.patch('/orgs/:orgRef/workspaces/:wsRef', zValidator('json', patchBody), async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, role } = await orgCtx(c.req.param('orgRef'), auth.user_id)
    if (!canWrite(role)) return c.json({ error: 'forbidden' }, 403)
    const ws = await resolve(orgId, 'workspace', orgId, c.req.param('wsRef'))
    const workspace = await store.updateScope(ws.id, c.req.valid('json'), auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ workspace })
  })

  app.delete('/orgs/:orgRef/workspaces/:wsRef', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, role } = await orgCtx(c.req.param('orgRef'), auth.user_id)
    if (!canDelete(role)) return c.json({ error: 'forbidden' }, 403)
    const ws = await resolve(orgId, 'workspace', orgId, c.req.param('wsRef'))
    await store.archiveScope(ws.id, auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ ok: true })
  })

  // ── projects ─────────────────────────────────────────────────────────────────

  async function wsCtx(c: { req: { param: (k: string) => string } }, userId: string) {
    const { org_id: orgId, role } = await orgCtx(c.req.param('orgRef'), userId)
    const ws = await resolve(orgId, 'workspace', orgId, c.req.param('wsRef'))
    return { org_id: orgId, role, wsId: ws.id }
  }

  app.get('/orgs/:orgRef/workspaces/:wsRef/projects', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, wsId } = await wsCtx(c, auth.user_id)
    return c.json({ projects: await store.listScopes(orgId, 'project', wsId) })
  })

  app.post('/orgs/:orgRef/workspaces/:wsRef/projects', zValidator('json', body), async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, role, wsId } = await wsCtx(c, auth.user_id)
    if (!canWrite(role)) return c.json({ error: 'forbidden' }, 403)
    const input = c.req.valid('json')
    const project = await store.createScope({ org_id: orgId, kind: 'project', parent_id: wsId, name: input.name, slug: input.slug, provision: true }, auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ project }, 201)
  })

  app.get('/orgs/:orgRef/workspaces/:wsRef/projects/:projRef', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, wsId } = await wsCtx(c, auth.user_id)
    const proj = await resolve(orgId, 'project', wsId, c.req.param('projRef'))
    return c.json({ project: store.toScope(proj) })
  })

  app.patch('/orgs/:orgRef/workspaces/:wsRef/projects/:projRef', zValidator('json', patchBody), async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, role, wsId } = await wsCtx(c, auth.user_id)
    if (!canWrite(role)) return c.json({ error: 'forbidden' }, 403)
    const proj = await resolve(orgId, 'project', wsId, c.req.param('projRef'))
    const project = await store.updateScope(proj.id, c.req.valid('json'), auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ project })
  })

  app.delete('/orgs/:orgRef/workspaces/:wsRef/projects/:projRef', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, role, wsId } = await wsCtx(c, auth.user_id)
    if (!canDelete(role)) return c.json({ error: 'forbidden' }, 403)
    const proj = await resolve(orgId, 'project', wsId, c.req.param('projRef'))
    await store.archiveScope(proj.id, auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ ok: true })
  })

  // ── environments ──────────────────────────────────────────────────────────────

  async function projCtx(c: { req: { param: (k: string) => string } }, userId: string) {
    const { org_id: orgId, role, wsId } = await wsCtx(c, userId)
    const proj = await resolve(orgId, 'project', wsId, c.req.param('projRef'))
    return { org_id: orgId, role, projId: proj.id }
  }

  app.get('/orgs/:orgRef/workspaces/:wsRef/projects/:projRef/envs', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, projId } = await projCtx(c, auth.user_id)
    return c.json({ envs: await store.listScopes(orgId, 'environment', projId) })
  })

  app.post('/orgs/:orgRef/workspaces/:wsRef/projects/:projRef/envs', zValidator('json', body), async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, role, projId } = await projCtx(c, auth.user_id)
    if (!canWrite(role)) return c.json({ error: 'forbidden' }, 403)
    const input = c.req.valid('json')
    const env = await store.createScope({ org_id: orgId, kind: 'environment', parent_id: projId, name: input.name, slug: input.slug }, auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ env }, 201)
  })

  app.get('/orgs/:orgRef/workspaces/:wsRef/projects/:projRef/envs/:envRef', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, projId } = await projCtx(c, auth.user_id)
    const env = await resolve(orgId, 'environment', projId, c.req.param('envRef'))
    return c.json({ env: store.toScope(env) })
  })

  app.patch('/orgs/:orgRef/workspaces/:wsRef/projects/:projRef/envs/:envRef', zValidator('json', patchBody), async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, role, projId } = await projCtx(c, auth.user_id)
    if (!canWrite(role)) return c.json({ error: 'forbidden' }, 403)
    const env = await resolve(orgId, 'environment', projId, c.req.param('envRef'))
    const updated = await store.updateScope(env.id, c.req.valid('json'), auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ env: updated })
  })

  app.delete('/orgs/:orgRef/workspaces/:wsRef/projects/:projRef/envs/:envRef', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId, role, projId } = await projCtx(c, auth.user_id)
    if (!canDelete(role)) return c.json({ error: 'forbidden' }, 403)
    const env = await resolve(orgId, 'environment', projId, c.req.param('envRef'))
    await store.archiveScope(env.id, auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ ok: true })
  })

  return app
}
