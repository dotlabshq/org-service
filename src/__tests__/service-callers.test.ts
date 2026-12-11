/**
 * Workspace ADR 0013 D6 (org 0.18): the routes that let any service through
 * check the caller against ORG_SERVICE_ACTIONS, here. Stage 1: a call the list
 * does not name is allowed and logged (`service_call_not_listed`);
 * `ENFORCE_SERVICE_ACTIONS=1` refuses it. Routes that already name their
 * callers (`/_/apps/register`, the account routes, member writes) keep their own rule.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { bootTestFoldBase, makeTestApp, type TestFoldBase } from './setup.js'
import { json, makeWorld, service, session, OWNER, type App, type World } from './kit.js'
import { ORG_SERVICE_ACTIONS } from '../lib/service-callers.js'

let fb: TestFoldBase
let app: App
let w: World
let warn: MockInstance
const KEYS = ['ENFORCE_SERVICE_ACTIONS', 'SERVICE_CALLERS', 'ORG_APP_REGISTRARS', 'ORG_ACCOUNT_CALLERS'] as const
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
const notListed = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('service_call_not_listed')).map((l) => JSON.parse(l) as Record<string, unknown>)

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  for (const k of KEYS) delete process.env[k]
  app = await makeTestApp(fb)
  w = await makeWorld(app)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  warn.mockRestore()
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
})

/** Every route in the list, as the service `caller` calls it. */
const calls = (caller: string) => {
  const t = service(caller)
  return {
    'org.list_all': () => app.get('/_/all-orgs', t),
    'org.read': () => app.get('/api/orgs/acme', t),
    'scope.read': () => app.get(`/api/orgs/acme/scopes/${w.acme.project}`, t),
    'authz.role': () => app.get(`/api/authz/role?scope=${w.acme.id}&user=u-member`, t),
    'authz.check': () => app.post('/api/authz/check', { app: 'org', action: 'org.read', scope_id: w.acme.id, user_id: 'u-member' }, t),
    'authz.permissions': () => app.post('/api/authz/permissions', { app: 'org', scope_id: w.acme.id, credential: { kind: 'org_key', role: 'admin', scopes: ['read'] } }, t),
    'app.read': () => app.get('/api/apps', t),
  }
}

describe('the list names who may call each route as themselves', () => {
  it('a product lists organizations and asks roles; flect reads a scope; integrations ask roles; webhooks ask what a key may do', () => {
    expect(Object.fromEntries(Object.entries(ORG_SERVICE_ACTIONS).map(([a, s]) => [a, 'services' in s ? s.services : undefined]))).toEqual({
      'org.list_all': ['product'],
      'org.read': undefined,
      'scope.read': ['flect'],
      'authz.role': ['integrations', 'integrations-vault', 'product'],
      'authz.check': undefined,
      'authz.permissions': ['webhooks'],
      'app.read': undefined,
    })
  })
})

describe('stage 1 (no ENFORCE_SERVICE_ACTIONS): allowed, and a call not listed is logged', () => {
  it('listed callers answer as before and are not logged', async () => {
    process.env['SERVICE_CALLERS'] = 'flect:flect-api,product:clave-api'
    expect((await calls('clave-api')['org.list_all']()).status).toBe(200)
    expect((await calls('flect-api')['scope.read']()).status).toBe(200)
    expect(await json(await calls('integrations-vault')['authz.role']())).toMatchObject({ role: 'member' })
    expect((await calls('integrations-service')['authz.role']()).status).toBe(200)
    expect((await calls('webhooks')['authz.permissions']()).status).toBe(200)
    expect(notListed()).toEqual([])
  })

  it('an unlisted caller gets the same answer as before, and one line per call', async () => {
    const all = calls('mystery')
    for (const [action, call] of Object.entries(all)) expect((await call()).status, action).toBe(200)
    expect(notListed().map((l) => [l['action'], l['service'], l['caller'], l['enforced']])).toEqual(
      Object.keys(all).map((a) => [a, 'org', 'mystery', false]))
    expect(notListed().find((l) => l['action'] === 'org.read')).toMatchObject({ route: 'GET /api/orgs/acme', org_id: w.acme.id })
  })

  it('`product` matches only through SERVICE_CALLERS: not a client called product, not product-service', async () => {
    for (const caller of ['product', 'product-service', 'clave-api']) expect((await calls(caller)['org.list_all']()).status).toBe(200)
    expect(notListed().map((l) => l['caller'])).toEqual(['product', 'product-service', 'clave-api'])
  })
})

describe('ENFORCE_SERVICE_ACTIONS=1: a call not listed is refused', () => {
  beforeEach(() => { process.env['ENFORCE_SERVICE_ACTIONS'] = '1' })

  it('403 service_not_allowed on every route in the list; a listed caller goes on', async () => {
    for (const [action, call] of Object.entries(calls('mystery'))) {
      const res = await call()
      expect(res.status, action).toBe(403)
      expect(await json(res)).toMatchObject({ error: 'forbidden', reason: 'service_not_allowed', permission: action })
    }
    process.env['SERVICE_CALLERS'] = 'flect:flect-api'
    expect((await calls('flect-api')['scope.read']()).status).toBe(200)
    expect((await calls('webhooks')['authz.permissions']()).status).toBe(200)
  })

  it('a person is not touched', async () => {
    expect((await app.get('/api/orgs/acme', session(OWNER))).status).toBe(200)
    expect((await app.get(`/api/authz/role?scope=${w.acme.id}`, session('u-member'))).status).toBe(200)
    expect((await app.post('/api/authz/permissions', { app: 'org', scope_id: w.acme.id }, session('u-member'))).status).toBe(200)
    expect(notListed()).toEqual([])
  })
})

describe('routes that already name their callers keep their own rule', () => {
  it('/_/apps/register: only the app itself or ORG_APP_REGISTRARS, whatever SERVICE_CALLERS says; no line from this check', async () => {
    process.env['SERVICE_CALLERS'] = 'billing:flect-api'
    const manifest = (name: string) => ({ name, origin: 'x', actions: { 'a.read': 'viewer' } })
    expect((await app.post('/_/apps/register', manifest('billing'), service('flect-api'))).status).toBe(403)
    expect((await app.post('/_/apps/register', manifest('billing'), service('billing'))).status).toBe(201)
    process.env['ORG_APP_REGISTRARS'] = 'flect:flect-api'
    expect((await app.post('/_/apps/register', manifest('flect'), service('flect-api'))).status).toBe(201)
    expect(notListed()).toEqual([])
  })

  it('the account routes are iam\'s (ORG_ACCOUNT_CALLERS), under enforcement too', async () => {
    process.env['ENFORCE_SERVICE_ACTIONS'] = '1'
    expect((await app.get('/_/users/u-member/sole-owner', service('quillpath-api'))).status).toBe(403)
    expect((await app.get('/_/users/u-member/sole-owner', service('iam'))).status).toBe(200)
    expect(notListed()).toEqual([])
  })
})
