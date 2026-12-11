/**
 * org 0.18.0: not ready until the projections are registered with foldbase.
 * Before that every route that holds data answers `503 not_ready` with
 * `Retry-After` (never a 500 from a missing projection), on every mount, the
 * internal one too; `/readyz` the same; `/healthz` stays 200 (liveness) with
 * `ready: false`. Discovery and the contract answer throughout.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, makeServiceToken, makeToken, type TestFoldBase } from './setup.js'
import { createApp, registerDefinitions } from '../app.js'
import { registerDefinitionsWithRetry } from '../lib/foldbase.js'
import { RETRY_AFTER_SECONDS, readiness } from '../lib/ready.js'

let fb: TestFoldBase
beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })

const client = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: `t-${randomUUID()}` })
function build(ready = readiness({ service: 'org-service', waiting_for: 'its projections are not registered with foldbase yet' }), f = client()) {
  const app = createApp(f, { ready })
  const req = (method: string, path: string, o: { token?: string; body?: unknown } = {}) => app.fetch(new Request(`http://localhost${path}`, {
    method, headers: { authorization: `Bearer ${o.token ?? makeToken()}`, 'content-type': 'application/json' },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  }))
  return { app, req, ready, f }
}

describe('before the projections are registered', () => {
  it('every route, on every mount, is 503 not_ready with Retry-After, whoever asks', async () => {
    const { req } = build()
    const cases: Array<[string, string, string?]> = [
      ['GET', '/api/orgs'], ['GET', '/orgs'], ['GET', '/v1/orgs'], ['POST', '/api/orgs'], ['GET', '/api/invitations'],
      ['GET', '/api/authz/role?scope=x', makeServiceToken('integrations')], ['POST', '/authz/permissions', makeServiceToken('webhooks')],
      ['POST', '/_/apps/register', makeServiceToken('billing')], ['GET', '/_/all-orgs', makeServiceToken('clave-api')], ['GET', '/all-orgs', makeServiceToken('clave-api')],
      ['GET', '/ui/'],
    ]
    for (const [method, path, token] of cases) {
      const res = await req(method, path, { ...(token ? { token } : {}), ...(method === 'GET' ? {} : { body: { name: 'billing', origin: 'x', actions: {}, app: 'x', scope_id: 'x' } }) })
      expect(res.status, `${method} ${path}`).toBe(503)
      expect(res.headers.get('retry-after')).toBe(String(RETRY_AFTER_SECONDS))
      expect(await res.json()).toEqual({ error: 'not_ready', ready: false, service: 'org-service', message: 'org-service is starting: its projections are not registered with foldbase yet' })
    }
  })

  it('/healthz stays 200 and says ready: false; /readyz is 503; discovery and the contract still answer', async () => {
    const { app } = build()
    const get = (p: string) => app.fetch(new Request(`http://localhost${p}`))
    const health = await get('/healthz')
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true, service: 'org-service', ready: false })
    const r = await get('/readyz')
    expect(r.status).toBe(503)
    expect(r.headers.get('retry-after')).toBe(String(RETRY_AFTER_SECONDS))
    expect((await r.json()).error).toBe('not_ready')
    for (const p of ['/api/.well-known/service', '/api/openapi.yaml', '/.well-known/service', '/openapi.yaml']) expect((await get(p)).status, p).toBe(200)
  })
})

describe('registration marks it ready, once it works', () => {
  it('failed attempts keep it not ready; the first success opens every mount, /readyz and /healthz say ready', async () => {
    const { app, req, ready, f } = build()
    let n = 0
    const register = async (x: FoldBase) => { if (++n < 3) throw new Error('auth not up'); await registerDefinitions(x) }
    const done = registerDefinitionsWithRetry(f, { delay_ms: 20, register, ready, log: () => {} })
    await new Promise((r) => setTimeout(r, 5))
    expect(ready.ready).toBe(false)
    expect((await req('POST', '/api/orgs', { body: { name: 'Acme' } })).status).toBe(503)
    expect(await done).toBe(true)
    expect(ready.ready).toBe(true)
    const r = await app.fetch(new Request('http://localhost/readyz'))
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ready: true, service: 'org-service' })
    expect(await (await app.fetch(new Request('http://localhost/healthz'))).json()).toEqual({ ok: true, service: 'org-service', ready: true })
    expect((await req('POST', '/api/orgs', { body: { name: 'Acme', slug: 'acme' } })).status).toBe(201)
    expect((await req('GET', '/api/orgs/acme')).status).toBe(200)
  })

  it('a registration that never works leaves it not ready', async () => {
    const { req, ready, f } = build()
    expect(await registerDefinitionsWithRetry(f, { attempts: 2, delay_ms: 1, register: async () => { throw new Error('down') }, ready, log: () => {} })).toBe(false)
    expect(ready.ready).toBe(false)
    expect((await req('GET', '/api/me')).status).toBe(503)
  })

  it('an app built without a readiness (its caller registered first: tests, other services\' tests) is ready', async () => {
    const f = client()
    await registerDefinitions(f)
    const app = createApp(f)
    expect((await app.fetch(new Request('http://localhost/readyz'))).status).toBe(200)
    expect(await (await app.fetch(new Request('http://localhost/healthz'))).json()).toEqual({ ok: true, service: 'org-service', ready: true })
  })
})
