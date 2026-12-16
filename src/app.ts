import { Hono, type Context } from 'hono'
import type { FoldBase } from '@baseworks/foldbase'
import { PROJECTIONS, POLICIES } from '@baseworks/org/projections'
import { orgsRouter } from './routes/orgs.js'
import { scopesRouter } from './routes/scopes.js'
import { authzRouter } from './routes/authz.js'
import { appsRouter } from './routes/apps.js'
import { internalRouter } from './routes/internal.js'
import { pagesRouter } from './routes/pages.js'
import { createRoleCache, withRoleCache } from './lib/role-cache.js'
import { StoreError, createStore } from './store.js'
import { alwaysReady, type Readiness } from './lib/ready.js'
import { admissionState } from './lib/admission.js'
import { serviceManifest } from '@baseworks/core/service'
import { readFileSync } from 'node:fs'

// Read once: the release is a build-time fact, and re-reading it per request
// would turn a manifest fetch into disk I/O.
const VERSION = (() => {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as
      { version?: string }).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

/** Register read models + policies on boot (idempotent, like migrations). */
export async function registerDefinitions(fb: FoldBase): Promise<void> {
  for (const p of PROJECTIONS) await fb.putProjection(p.def)
  for (const p of POLICIES) await fb.putPolicy(p)
}

/** A store's refusal becomes its own status and code; anything else is a 500 that says nothing. */
const onError = (err: Error, c: Context) => {
  if (err instanceof StoreError) return c.json({ error: err.code, message: err.message, ...((err as { details?: object }).details ?? {}) }, err.status as never)
  const status = (err as { status?: number }).status
  if (typeof status === 'number' && status >= 400 && status < 600) {
    return c.json({ error: (err as { code?: string }).code ?? 'error', message: err.message }, status as never)
  }
  console.error(err)
  return c.json({ error: 'internal', message: 'Internal server error' }, 500)
}

/** Answer before the projections are registered: liveness, readiness, discovery, the contract. */
const UNGATED = new Set(['/healthz', '/readyz', '/.well-known/service', '/openapi.yaml', '/api/.well-known/service', '/api/openapi.yaml'])

/** Build the org-service Hono app over a foldbase client. */
export function createApp(fb: FoldBase, opts: { ready?: Readiness } = {}): Hono {
  // Roles are remembered for a few seconds; every membership write forgets them.
  const store = withRoleCache(createStore(fb), createRoleCache())
  // Without one, the caller registered the projections before building the app.
  const ready = opts.ready ?? alwaysReady('org-service')
  const app = new Hono()

  // Liveness: 200 while the process runs, and whether it is ready yet. Readiness: /readyz, 503 until ready.
  // With ADMISSION_URL set, also whether the product could be asked last time; `ok` does not depend on it.
  app.get('/healthz', (c) => c.json({ ok: true, service: 'org-service', ready: ready.ready, ...(admissionState() ? { admission: admissionState() } : {}) }))
  app.get('/readyz', (c) => ready.readyz(c))

  // Every other route reads or writes foldbase (the pages through the API): until
  // the projections are registered, 503 not_ready with Retry-After, never a 500.
  // Discovery and the contract are not gated: they say what this is, not what it holds.
  const gate = ready.gate()
  app.use('*', async (c, next) => (UNGATED.has(c.req.path) ? next() : gate(c, next)))

  // Three mounts (workspace ADR 0003):
  //
  //   /api   the API — what a gateway publishes at `/v1/org`, replacing the
  //          prefix. Discovery and the contract are part of it.
  //   /ui    pages — choose, create, members, invitations, settings; published
  //          at `/org`. They are clients of `api`, with the person's token.
  //   /_     internal — other services on the same network: `/_/apps/register`,
  //          `/_/all-orgs`. Never mapped by a gateway.
  //   /      not published either: `/healthz`.
  //
  // The service never encodes where it is published or under which version.
  const api = new Hono()

  // What this service is and what contract it speaks. Unauthenticated: it holds
  // no secrets, and its readers include the gateway and signed-out clients.
  const manifest = (c: Context) =>
    c.json(
      serviceManifest({
        name: 'org',
        version: VERSION,
        // Moves only when the HTTP surface breaks callers, not every release.
        api_version: '1.0',
        openapi_url: '/openapi.yaml',
        capabilities: [
          'orgs',
          'members',
          'invitations',
          'scopes',
          'pdp',
          'principals',
          'denials',
          'agent_standing',
          'members_resolve',
          'directory',
        ],
      }),
    )

  // The contract itself, served from the repo file so document and code ship
  // together and cannot drift apart between releases.
  const contract = (c: Context) => {
    try {
      const spec = readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8')
      return c.body(spec, 200, { 'content-type': 'application/yaml; charset=utf-8' })
    } catch {
      return c.json({ error: 'spec not bundled with this build' }, 404)
    }
  }

  api.get('/.well-known/service', manifest)
  api.get('/openapi.yaml', contract)

  const routers = [orgsRouter(store), scopesRouter(store), authzRouter(store), appsRouter(store)]
  for (const r of routers) api.route('/', r)
  // The pages reach `api` directly, so it carries the error handler itself.
  api.onError(onError)
  app.route('/api', api)

  app.route('/ui', pagesRouter(api, { mount: '/ui' }))

  // Internal: under `/_` only, never under `/api`.
  const internal = internalRouter(store)
  app.route('/_', internal)

  // ── Until every direct caller names `/api` and `/_` ─────────────────────
  // The API used to be mounted at the root, and before that under `/v1`. Both
  // stay for now: seven product services, the flect broker and clave reach
  // this service on its own address and ask the root (`/authz/role`), and the
  // published @baseworks/org client is pointed at whatever base it is given.
  // A gateway that still strips `/v1/org` also lands here. Removing these two
  // mounts is the next step, and it is the breaking one.
  //
  // The internal routes stay reachable at their old addresses too (`/all-orgs`
  // for clave, `/apps/register` for the flect broker). That is safe to leave:
  // what guards them is who is calling, and that check travels with the route.
  app.get('/.well-known/service', manifest)
  app.get('/openapi.yaml', contract)
  for (const r of [...routers, internal]) app.route('/', r)
  for (const r of [...routers, internal]) app.route('/v1', r)

  app.onError(onError)

  return app
}
