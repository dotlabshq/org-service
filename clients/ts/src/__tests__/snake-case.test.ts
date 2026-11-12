/**
 * @baseworks/org 2.6.0: names are snake_case. The camelCase spellings stay,
 * deprecated, with the same values, for the services that have not moved
 * (billing, invoice, pay, catalog, stripe, ledger call `requireOrg({ baseUrl })`,
 * `createOrgClient({ baseUrl })` and read `c.get('orgId')`).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { OrgClient, createOrgClient, permissionReader } from '../client.js'
import { requireOrg, resolveOrgContext } from '../hono.js'
import { mocks, server, TEST_BASE } from './helpers.js'

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const ORG_ID = '01a0f332-ace0-7c81-9321-e95ecadce4d3'
const SCOPE_ID = '01a0f48e-c416-7d70-841e-3c4330767f05'

const asked: Array<{ url: string; body: unknown }> = []
const recorder = (answer: unknown) => ((async (url: string, init?: RequestInit) => {
  asked.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined })
  return new Response(JSON.stringify(answer), { status: 200 })
}) as unknown as typeof fetch)

describe('client options', () => {
  it('base_url and internal_url are read; baseUrl and internalUrl still are', async () => {
    for (const opts of [{ base_url: 'http://org.test/api/', internal_url: 'http://org.test/_/' }, { baseUrl: 'http://org.test/api/', internalUrl: 'http://org.test/_/' }]) {
      asked.length = 0
      const c = new OrgClient({ ...opts, token: 't', fetch: recorder({ apps: [], app: { id: 'a' } }) })
      await c.listApps()
      await c.registerApp({ name: 'x', origin: 'http://x', actions: {} })
      expect(asked.map((a) => a.url)).toEqual(['http://org.test/api/apps', 'http://org.test/_/apps/register'])
    }
    expect(() => new OrgClient({} as never)).toThrow(/base_url/)
    expect(() => createOrgClient({ token: 't' } as never)).toThrow(/base_url/)
  })

  it('check and permissions take scope_id and user_id; scopeId and userId still work; the request body is the same', async () => {
    const run = async (input: Record<string, unknown>, method: 'check' | 'permissions') => {
      asked.length = 0
      const c = new OrgClient({ base_url: 'http://org.test/api', fetch: recorder({ allowed: true, permissions: [] }) })
      await (c as any)[method]({ app: 'qp', ...(method === 'check' ? { action: 'a.b' } : {}), ...input })
      return asked[0]!
    }
    for (const method of ['check', 'permissions'] as const) {
      const a = await run({ scope_id: 'acme', user_id: 'u1' }, method)
      const b = await run({ scopeId: 'acme', userId: 'u1' }, method)
      expect(b).toEqual(a)
      expect(a.body).toMatchObject({ app: 'qp', scope_id: 'acme', user_id: 'u1' })
      await expect(run({}, method)).rejects.toThrow(/scope_id/)
    }
  })

  it('permissionReader takes ttl_seconds and max_entries; ttlSeconds and maxEntries still work', async () => {
    for (const opts of [{ ttl_seconds: 30, max_entries: 1 }, { ttlSeconds: 30, maxEntries: 1 }]) {
      let t = 0
      let loads = 0
      const r = permissionReader({ ...opts, now: () => t })
      const load = async () => { loads++; return { app: 'a', scope_id: 's', role: 'member' as const, permissions: [] } }
      await r.read('k', load); await r.read('k', load)
      expect(loads).toBe(1)
      t = 31_000
      await r.read('k', load)
      expect(loads).toBe(2)
      await r.read('other', load); await r.read('k', load) // one entry at most: the second evicts
      expect(loads).toBe(4)
    }
    const off = permissionReader({ ttl_seconds: 0 })
    let n = 0
    await off.read('k', async () => { n++; return { app: 'a', scope_id: 's', role: 'member' as const, permissions: [] } })
    await off.read('k', async () => { n++; return { app: 'a', scope_id: 's', role: 'member' as const, permissions: [] } })
    expect(n).toBe(2)
  })
})

describe('resolveOrgContext', () => {
  const opts = { base_url: TEST_BASE }
  it('answers in both spellings: org_id, org_role, scope_id and the deprecated orgId, orgRole, scopeId', async () => {
    mocks.mockGet('/authz/role', { role: 'admin', via: { scope_id: ORG_ID, scope_kind: 'org' } })
    mocks.mockGet(`/orgs/${ORG_ID}/scopes/${SCOPE_ID}`, { scope: { id: SCOPE_ID } })
    const r = await resolveOrgContext(opts, { bearer: 't', auth: { user_id: 'u1', token_type: 'user' }, orgRef: 'acme', scopeRef: SCOPE_ID })
    expect(r).toEqual({
      ok: true, org_id: ORG_ID, org_role: 'admin', scope_id: SCOPE_ID, orgId: ORG_ID, orgRole: 'admin', scopeId: SCOPE_ID,
    })
  })

  it('reads the caller in either spelling: a service by token_type or tokenType, a bound token by org_id or orgId', async () => {
    for (const auth of [{ user_id: 'svc', token_type: 'service' as const }, { userId: 'svc', tokenType: 'service' as const }]) {
      expect(await resolveOrgContext(opts, { bearer: 't', auth, orgRef: ORG_ID })).toEqual({ ok: true, org_id: ORG_ID, org_role: 'service', orgId: ORG_ID, orgRole: 'service' })
    }
    mocks.mockGet('/authz/role', { role: 'member', via: { scope_id: ORG_ID, scope_kind: 'org' } })
    for (const auth of [{ user_id: 'u', token_type: 'assistant' as const, org_id: 'other' }, { userId: 'u', tokenType: 'assistant' as const, orgId: 'other' }]) {
      expect(await resolveOrgContext(opts, { bearer: 't', auth, orgRef: 'acme' })).toMatchObject({ ok: false, status: 403, error: 'org_mismatch' })
    }
  })

  it('baseUrl still names org-service; none names nothing', async () => {
    mocks.mockGet('/authz/role', { role: 'viewer', via: { scope_id: ORG_ID, scope_kind: 'org' } })
    expect(await resolveOrgContext({ baseUrl: TEST_BASE }, { bearer: 't', auth: { userId: 'u', tokenType: 'user' }, orgRef: 'acme' })).toMatchObject({ ok: true, org_role: 'viewer' })
    await expect(resolveOrgContext({} as never, { bearer: 't', auth: { user_id: 'u', token_type: 'user' }, orgRef: 'acme' })).rejects.toThrow(/base_url/)
  })
})

describe('requireOrg', () => {
  const mount = (o: Record<string, unknown>, auth: Record<string, unknown> = { user_id: 'u1', token_type: 'user' }, setup?: (c: any) => void) => {
    const app = new Hono()
    app.use('*', async (c, next) => { c.set('auth', auth as never); setup?.(c); await next() })
    app.use('*', requireOrg(o as never))
    app.get('/x', (c) => c.json({
      org_id: c.get('org_id'), org_role: c.get('org_role'), scope_id: c.get('scope_id') ?? null, bearer: c.get('bearer'),
      orgId: c.get('orgId'), orgRole: c.get('orgRole'), scopeId: c.get('scopeId') ?? null,
    }))
    return app
  }
  const ask = (app: Hono, h: Record<string, string> = {}) => app.request('/x', { headers: { Authorization: 'Bearer tok', 'X-Org-Id': 'acme', ...h } })

  it('sets org_id, org_role, scope_id, bearer and, deprecated, orgId, orgRole, scopeId, with the same values', async () => {
    mocks.mockGet('/authz/role', { role: 'admin', via: { scope_id: ORG_ID, scope_kind: 'org' } })
    mocks.mockGet(`/orgs/${ORG_ID}/scopes/${SCOPE_ID}`, { scope: { id: SCOPE_ID } })
    const res = await ask(mount({ base_url: TEST_BASE }), { 'X-Flect-Scope': SCOPE_ID })
    expect(await res.json()).toEqual({
      org_id: ORG_ID, org_role: 'admin', scope_id: SCOPE_ID, bearer: 'tok', orgId: ORG_ID, orgRole: 'admin', scopeId: SCOPE_ID,
    })
  })

  it('no scope named: neither scope key is set', async () => {
    mocks.mockGet('/authz/role', { role: 'member', via: { scope_id: ORG_ID, scope_kind: 'org' } })
    const body = await (await ask(mount({ base_url: TEST_BASE }))).json()
    expect(body).toMatchObject({ org_id: ORG_ID, scope_id: null, scopeId: null })
  })

  it('options: scope_header and scopeHeader both name the header; baseUrl still works', async () => {
    mocks.mockGet('/authz/role', { role: 'member', via: { scope_id: ORG_ID, scope_kind: 'org' } })
    mocks.mockGet(`/orgs/${ORG_ID}/scopes/${SCOPE_ID}`, { scope: { id: SCOPE_ID } })
    for (const o of [{ base_url: TEST_BASE, scope_header: 'X-S' }, { baseUrl: TEST_BASE, scopeHeader: 'X-S' }]) {
      const body = await (await ask(mount(o), { 'X-S': SCOPE_ID })).json()
      expect(body).toMatchObject({ scope_id: SCOPE_ID, scopeId: SCOPE_ID })
    }
  })

  it('forwards realm_token, falling back to the old realmToken key, then the header', async () => {
    mocks.mockGet('/authz/role', { role: 'member', via: { scope_id: ORG_ID, scope_kind: 'org' } })
    expect((await (await ask(mount({ base_url: TEST_BASE }, undefined, (c) => c.set('realm_token', 'jwt-new')))).json()).bearer).toBe('jwt-new')
    expect((await (await ask(mount({ base_url: TEST_BASE }, undefined, (c) => c.set('realmToken', 'jwt-old')))).json()).bearer).toBe('jwt-old')
    expect((await (await ask(mount({ base_url: TEST_BASE }))).json()).bearer).toBe('tok')
  })

  it('an auth object with only the old names (a service on @baseworks/auth before 2.3) still resolves', async () => {
    mocks.mockGet('/authz/role', { role: 'member', via: { scope_id: ORG_ID, scope_kind: 'org' } })
    const res = await ask(mount({ baseUrl: TEST_BASE }, { userId: 'u1', tokenType: 'user' }))
    expect(await res.json()).toMatchObject({ org_id: ORG_ID, orgId: ORG_ID })
  })
})
