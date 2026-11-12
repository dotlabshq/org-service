/**
 * The client against the real routes: what `requireOrg`, `resolveOrgContext`
 * and `permissionReader` make of each kind of principal (0.13).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { requireAuth } from '@baseworks/auth/hono'
import { createOrgClient, permissionReader } from '../../clients/ts/src/client.js'
import { requireOrg, resolveOrgContext } from '../../clients/ts/src/hono.js'
import { bootTestFoldBase, makeTestApp, type TestFoldBase } from './setup.js'
import { agent, humanToken, json, legacyAssistant, machine, makeWorld, service, session, type App, type World } from './kit.js'

let fb: TestFoldBase
let app: App
let w: World
const BASE = 'http://org.test/api'
const viaApp = ((url: string | URL | Request, init?: RequestInit) => app.app.fetch(new Request(url, init))) as typeof fetch

beforeAll(async () => {
  fb = await bootTestFoldBase()
  app = await makeTestApp(fb)
  w = await makeWorld(app)
  await app.post('/_/apps/register', {
    name: 'qp', origin: 'https://qp.test',
    actions: { 'deal.read': { min_role: 'viewer', access: 'read' }, 'deal.write': 'member', 'key.make': { min_role: 'member', requires: 'session' }, 'x.noagent': { min_role: 'viewer', deny_kinds: ['agent'] } },
  }, service('qp'))
}, 30_000)
afterAll(async () => { await fb.stop() })

const claims = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as Record<string, any>
/** What requireAuth would make of the token: the shape `resolveOrgContext` is given. */
const authOf = (token: string) => {
  const c = claims(token)
  return {
    user_id: String(c['sub']),
    token_type: (c['kind'] === 'machine' ? 'machine' : c['type'] === 'service' ? 'service' : c['type'] === 'assistant' || c['kind'] === 'agent' ? 'assistant' : 'user') as 'user' | 'service' | 'assistant' | 'machine',
    ...(c['org_id'] ? { org_id: c['org_id'] as string } : {}),
  }
}
/** What a resolution says: the names it has, and the ones it keeps for callers that have not moved. */
const resolved = (id: string, role: string) => ({ ok: true, org_id: id, org_role: role, orgId: id, orgRole: role })
const resolve = (token: string, orgRef: string | undefined, scopeRef?: string) =>
  resolveOrgContext({ base_url: BASE, fetch: viaApp }, { bearer: token, auth: authOf(token), orgRef, ...(scopeRef ? { scopeRef } : {}) })

describe('resolveOrgContext with each principal, against the real routes', () => {
  it('a person: their role; a stranger: forbidden', async () => {
    expect(await resolve(session(w.u.member), w.acme.slug)).toEqual(resolved(w.acme.id, 'member'))
    expect(await resolve(humanToken(w.u.admin, { access: ['read'] }), w.acme.id)).toMatchObject({ ok: true, org_role: 'admin' })
    expect(await resolve(session(w.u.none), w.acme.slug)).toMatchObject({ ok: false, status: 403, error: 'forbidden' })
  })

  it('an agent: its person\'s role, in any spelling of the organization', async () => {
    for (const ref of [w.acme.slug, w.acme.id, w.acme.short_id]) {
      expect(await resolve(agent('agt-1', w.u.admin), ref), ref).toEqual(resolved(w.acme.id, 'admin'))
    }
    expect(await resolve(legacyAssistant(w.u.viewer), w.acme.slug)).toMatchObject({ ok: true, org_role: 'viewer' })
    expect(await resolve(agent('agt-1', w.u.none), w.acme.slug)).toMatchObject({ ok: false, error: 'forbidden' })
  })

  it('an agent with nobody behind it is forbidden', async () => {
    expect(await resolve(agent('agt-0', undefined), w.acme.slug)).toMatchObject({ ok: false, status: 403, error: 'forbidden' })
  })

  it('a machine: its role in its organization', async () => {
    for (const role of ['viewer', 'member', 'admin', 'owner']) {
      expect(await resolve(machine('k', { org: w.acme.id, role }), w.acme.id), role).toEqual(resolved(w.acme.id, role))
    }
    expect(await resolve(machine('k', { org: w.acme.id, role: 'admin' }), w.acme.slug)).toMatchObject({ ok: true, org_role: 'admin' })
  })

  it('a machine elsewhere is forbidden: it is nobody in another organization', async () => {
    expect(await resolve(machine('k', { org: w.acme.id, role: 'owner' }), w.globex.id)).toMatchObject({ ok: false, status: 403, error: 'forbidden' })
    expect(await resolve(machine('k', { org: w.globex.id, role: 'owner' }), w.acme.id)).toMatchObject({ ok: false, status: 403 })
    expect(await resolve(machine('k', { role: 'owner' }), w.acme.id)).toMatchObject({ ok: false, status: 403 })
    expect(await resolve(machine('k', { org: w.acme.id }), w.acme.id)).toMatchObject({ ok: false, status: 403 })
  })

  it('a bound agent in the wrong organization is forbidden, in the right one fine', async () => {
    expect(await resolve(agent('a', w.u.owner, { org: w.globex.id }), w.acme.id)).toMatchObject({ ok: false, status: 403 })
    expect(await resolve(agent('a', w.u.owner, { org: w.acme.id }), w.acme.id)).toMatchObject({ ok: true, org_role: 'owner' })
  })

  it('a credential bound by slug is org_mismatch on the client\'s plain comparison: pinned', async () => {
    // The service accepts a binding by slug, the client compares it with the id as text.
    expect(await resolve(agent('a', w.u.owner, { org: w.acme.slug }), w.acme.id)).toMatchObject({ ok: false, status: 403, error: 'org_mismatch' })
  })

  it('a service names the organization by id and is trusted as itself; a scope in it resolves', async () => {
    expect(await resolve(service('svc'), w.acme.id)).toEqual(resolved(w.acme.id, 'service'))
    expect(await resolve(session(w.u.member), w.acme.slug, w.acme.project)).toMatchObject({ ok: true, scope_id: w.acme.project, scopeId: w.acme.project })
    expect(await resolve(session(w.u.member), w.acme.slug, 'no-such')).toMatchObject({ ok: false, status: 404, error: 'scope_not_found' })
  })

  it('no X-Org-Id and an organization that is not there', async () => {
    expect(await resolve(session(w.u.member), undefined)).toMatchObject({ ok: false, status: 400, error: 'org_required' })
    expect(await resolve(session(w.u.member), 'no-such-org')).toMatchObject({ ok: false, status: 404, error: 'org_not_found' })
    // an agent asking for a scope: through its person's membership, through the real /orgs/:ref/scopes route
    expect(await resolve(agent('a', w.u.member), w.acme.slug, w.acme.project)).toMatchObject({ ok: true })
  })
})

describe('requireOrg as middleware, with real tokens', () => {
  const guarded = () => {
    const a = new Hono()
    a.use('*', requireAuth)
    a.use('*', requireOrg({ base_url: BASE, fetch: viaApp }))
    a.get('/x', (c) => c.json({ org_id: c.get('org_id'), role: c.get('org_role'), old_org_id: c.get('orgId'), old_role: c.get('orgRole') }))
    return a
  }
  const get = (token: string, org: string) => guarded().fetch(new Request('http://svc/x', { headers: { Authorization: `Bearer ${token}`, 'X-Org-Id': org } }))

  it('a person, an agent and a machine get their role; a machine elsewhere does not', async () => {
    expect(await json(await get(session(w.u.admin), w.acme.slug))).toEqual({ org_id: w.acme.id, role: 'admin', old_org_id: w.acme.id, old_role: 'admin' })
    expect(await json(await get(agent('a', w.u.member), w.acme.slug))).toEqual({ org_id: w.acme.id, role: 'member', old_org_id: w.acme.id, old_role: 'member' })
    expect(await json(await get(machine('k', { org: w.acme.id, role: 'viewer' }), w.acme.id))).toEqual({ org_id: w.acme.id, role: 'viewer', old_org_id: w.acme.id, old_role: 'viewer' })
    expect((await get(machine('k', { org: w.acme.id, role: 'owner' }), w.globex.id)).status).toBe(403)
    expect((await get(agent('a', undefined), w.acme.id)).status).toBe(403)
  })
})

describe('permissions and check from the client, for each principal', () => {
  const as = (token: string) => createOrgClient({ base_url: BASE, token, fetch: viaApp })

  it('permissions: an agent has its person\'s, less what a session alone may do', async () => {
    expect((await as(agent('a', w.u.member)).permissions({ app: 'qp', scope_id: w.acme.id })).permissions.sort()).toEqual(['deal.read', 'deal.write'])
    expect((await as(session(w.u.member)).permissions({ app: 'qp', scope_id: w.acme.id })).permissions.sort()).toEqual(['deal.read', 'deal.write', 'key.make', 'x.noagent'])
    expect((await as(machine('k', { org: w.acme.id, role: 'viewer', access: ['read'] })).permissions({ app: 'qp', scope_id: w.acme.id })).permissions.sort()).toEqual(['deal.read'])
    expect(await as(agent('a', w.u.member, { org: w.globex.id })).permissions({ app: 'qp', scope_id: w.acme.id })).toMatchObject({ role: 'none', permissions: [] })
  })

  it('check shows kind_not_allowed to the client types', async () => {
    const r = await as(agent('a', w.u.owner)).check({ app: 'qp', action: 'x.noagent', scope_id: w.acme.id })
    expect(r).toMatchObject({ allowed: false, reason: 'kind_not_allowed' })
  })

  it('permissionReader remembers one principal\'s set apiece, and a failure is not remembered', async () => {
    let t = 0
    const reader = permissionReader({ ttlSeconds: 30, now: () => t })
    let calls = 0
    const load = (token: string) => () => { calls++; return as(token).permissions({ app: 'qp', scope_id: w.acme.id }) }
    const a = await reader.read('agent:a:acme', load(agent('a', w.u.member)))
    const s = await reader.read('session:m:acme', load(session(w.u.member)))
    expect(a.permissions).not.toContain('key.make')
    expect(s.permissions).toContain('key.make')
    await reader.read('agent:a:acme', load(agent('a', w.u.member)))
    expect(calls).toBe(2)
    t += 31_000
    await reader.read('agent:a:acme', load(agent('a', w.u.member)))
    expect(calls).toBe(3)
    const broken = permissionReader()
    await expect(broken.read('k', () => as(session(w.u.member)).permissions({ app: 'qp', scope_id: 'no-such-scope' }))).rejects.toThrow()
    expect(await broken.read('k', load(session(w.u.member)))).toBeTruthy()
  })
})
