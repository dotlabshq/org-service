/**
 * org-service's own routes, for every kind of principal (0.13, workspace ADR
 * 0004). A person is whoever the token acts for; every write needs a signed-in
 * person; a read needs `read`; a credential bound to one organization sees that
 * one; a machine, or an agent with nobody behind it, does none of this. And on
 * every refusal nothing was written.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootTestFoldBase, makeTestApp, type TestFoldBase } from './setup.js'
import { agent, humanToken, json, legacyAssistant, machine, makeWorld, service, session, type App, type World } from './kit.js'

let fb: TestFoldBase
let app: App
let w: World
let invitationId: string
let ws: string, proj: string, env: string

beforeAll(async () => {
  fb = await bootTestFoldBase()
  app = await makeTestApp(fb)
  w = await makeWorld(app)
  invitationId = (await json<{ invitation: { id: string } }>(await app.post('/api/orgs/acme/invitations', { email: 'new@acme.test', role: 'member' }, session(w.u.owner)))).invitation.id
  ws = 'default'
  proj = (await json<{ projects: Array<{ slug: string }> }>(await app.get(`/api/orgs/acme/workspaces/${ws}/projects`, session(w.u.owner)))).projects[0]!.slug
  env = (await json<{ envs: Array<{ slug: string }> }>(await app.get(`/api/orgs/acme/workspaces/${ws}/projects/${proj}/envs`, session(w.u.owner)))).envs[0]!.slug
}, 30_000)
afterAll(async () => { await fb.stop() })

const eventCount = async () => (await app.raw().readAll({ limit: 100_000 })).length

interface Route { method: string; path: () => string; body?: unknown; read: boolean; sessionOnly?: boolean }
const O = '/api/orgs/acme'
const routes = (): Route[] => [
  { method: 'GET', path: () => '/api/orgs', read: true },
  { method: 'POST', path: () => '/api/orgs', body: { name: 'Nope', slug: 'nope' }, read: false },
  { method: 'GET', path: () => O, read: true },
  { method: 'PATCH', path: () => O, body: { name: 'Renamed' }, read: false },
  { method: 'DELETE', path: () => O, read: false },
  { method: 'PATCH', path: () => `${O}/metadata`, body: { k: 'v' }, read: false },
  { method: 'DELETE', path: () => `${O}/metadata/k`, read: false },
  { method: 'GET', path: () => `${O}/members`, read: true },
  { method: 'POST', path: () => `${O}/members`, body: { user_id: 'u-new', role: 'owner' }, read: false },
  { method: 'PATCH', path: () => `${O}/members/u-viewer`, body: { role: 'owner' }, read: false },
  { method: 'DELETE', path: () => `${O}/members/u-viewer`, read: false },
  { method: 'GET', path: () => `${O}/invitations`, read: true },
  { method: 'POST', path: () => `${O}/invitations`, body: { email: 'x@y.test', role: 'admin' }, read: false },
  { method: 'DELETE', path: () => `${O}/invitations/${invitationId}`, read: false },
  { method: 'GET', path: () => '/api/invitations', read: true },
  { method: 'POST', path: () => `/api/invitations/${invitationId}/accept`, read: false },
  { method: 'POST', path: () => `/api/invitations/${invitationId}/decline`, read: false },
  { method: 'GET', path: () => `${O}/denials`, read: true, sessionOnly: true },
  { method: 'GET', path: () => `${O}/workspaces`, read: true },
  { method: 'POST', path: () => `${O}/workspaces`, body: { name: 'W2' }, read: false },
  { method: 'GET', path: () => `${O}/workspaces/${ws}`, read: true },
  { method: 'PATCH', path: () => `${O}/workspaces/${ws}`, body: { name: 'WW' }, read: false },
  { method: 'DELETE', path: () => `${O}/workspaces/${ws}`, read: false },
  { method: 'GET', path: () => `${O}/workspaces/${ws}/projects`, read: true },
  { method: 'POST', path: () => `${O}/workspaces/${ws}/projects`, body: { name: 'P2' }, read: false },
  { method: 'GET', path: () => `${O}/workspaces/${ws}/projects/${proj}`, read: true },
  { method: 'PATCH', path: () => `${O}/workspaces/${ws}/projects/${proj}`, body: { name: 'PP' }, read: false },
  { method: 'DELETE', path: () => `${O}/workspaces/${ws}/projects/${proj}`, read: false },
  { method: 'GET', path: () => `${O}/workspaces/${ws}/projects/${proj}/envs`, read: true },
  { method: 'POST', path: () => `${O}/workspaces/${ws}/projects/${proj}/envs`, body: { name: 'E2' }, read: false },
  { method: 'GET', path: () => `${O}/workspaces/${ws}/projects/${proj}/envs/${env}`, read: true },
  { method: 'PATCH', path: () => `${O}/workspaces/${ws}/projects/${proj}/envs/${env}`, body: { name: 'EE' }, read: false },
  { method: 'DELETE', path: () => `${O}/workspaces/${ws}/projects/${proj}/envs/${env}`, read: false },
  { method: 'GET', path: () => `${O}/scopes/${w.acme.project}`, read: true },
  { method: 'GET', path: () => '/api/apps', read: true },
  { method: 'GET', path: () => '/api/apps/quillpath/policies', read: true },
]

const call = (r: Route, token: string) => app.send(r.method, r.path(), r.body, token)

const OWNER = () => w.u.owner
const principals = () => ({
  nobody: [
    ['machine admin of acme', machine('k1', { org: w.acme.id, role: 'admin' })],
    ['machine owner of acme, read+write', machine('k2', { org: w.acme.id, role: 'owner', access: ['read', 'write'] })],
    ['machine of another org', machine('k3', { org: w.globex.id, role: 'owner' })],
    ['machine with no org', machine('k4', { role: 'owner' })],
    ['agent with nobody behind it', agent('a0', undefined)],
  ] as Array<[string, string]>,
  /** may read what the person may, never write */
  tokens: [
    ['human API token, read+write', humanToken(OWNER(), { access: ['read', 'write'] })],
    ['human API token, no access claim', humanToken(OWNER())],
    ['legacy assistant', legacyAssistant(OWNER())],
    ['agent of the owner', agent('a1', OWNER())],
    ['agent of the owner, read+write', agent('a2', OWNER(), { access: ['read', 'write'] })],
    ['agent of the owner, read', agent('a3', OWNER(), { access: ['read'] })],
  ] as Array<[string, string]>,
  cannotRead: [
    ['human API token, access []', humanToken(OWNER(), { access: [] })],
    ['agent, access []', agent('a4', OWNER(), { access: [] })],
    ['human API token, write only', humanToken(OWNER(), { access: ['write'] })],
  ] as Array<[string, string]>,
  otherOrg: [
    ['agent bound to globex', agent('a5', OWNER(), { org: w.globex.id })],
    ['human API token bound to globex', humanToken(OWNER(), { org: w.globex.id })],
    ['legacy assistant bound to globex', legacyAssistant(OWNER(), { org: w.globex.id })],
  ] as Array<[string, string]>,
})

describe('a machine, or an agent with nobody behind it, does nothing here', () => {
  it('403 forbidden on every route, and nothing is written', async () => {
    const before = await eventCount()
    for (const [name, token] of principals().nobody) {
      for (const r of routes()) {
        const res = await call(r, token)
        expect(res.status, `${name} ${r.method} ${r.path()}`).toBe(403)
        expect((await json<{ error: string }>(res)).error, `${name} ${r.method} ${r.path()}`).toBe('forbidden')
      }
    }
    expect(await eventCount()).toBe(before)
  })
})

describe('every write needs a signed-in person', () => {
  it('an API token, an agent and the old assistant are 403 session_required on every write, and nothing is written', async () => {
    const before = await eventCount()
    for (const [name, token] of [...principals().tokens, ...principals().otherOrg]) {
      for (const r of routes().filter((x) => !x.read)) {
        const res = await call(r, token)
        expect(res.status, `${name} ${r.method} ${r.path()}`).toBe(403)
        expect((await json<{ error: string }>(res)).error, `${name} ${r.method} ${r.path()}`).toBe('session_required')
      }
    }
    expect(await eventCount()).toBe(before)
  })

  it('a token that cannot read is refused the write the same way (it is not a session either)', async () => {
    for (const [name, token] of principals().cannotRead) {
      for (const r of routes().filter((x) => !x.read)) {
        expect((await call(r, token)).status, `${name} ${r.method} ${r.path()}`).toBe(403)
      }
    }
  })

  it('no token and a bad token are 401', async () => {
    expect((await app.app.fetch(new Request('http://localhost/api/orgs/acme/members', { method: 'POST', body: '{}' }))).status).toBe(401)
    expect((await app.send('POST', `${O}/members`, { user_id: 'x', role: 'owner' }, 'garbage')).status).toBe(401)
  })

  it('a session is allowed: the owner does it all (and the work is done)', async () => {
    const s = session(OWNER())
    const org = async (path: string, method = 'GET', body?: unknown) => app.send(method, `/api/orgs/acme${path}`, body, s)
    expect((await org('/members', 'POST', { user_id: 'u-extra', role: 'member' })).status).toBe(201)
    expect((await org('/members/u-extra', 'PATCH', { role: 'viewer' })).status).toBe(200)
    expect((await org('/members/u-extra', 'DELETE')).status).toBe(200)
    expect((await org('/invitations', 'POST', { email: 'ok@acme.test', role: 'viewer' })).status).toBe(201)
    expect((await org('/metadata', 'PATCH', { k: 'v' })).status).toBe(200)
    expect((await org('/metadata/k', 'DELETE')).status).toBe(200)
    expect((await org('/workspaces', 'POST', { name: 'W9' })).status).toBe(201)
    expect((await app.send('POST', '/api/orgs', { name: 'Mine', slug: 'mine' }, s)).status).toBe(201)
  })
})

describe('reads', () => {
  const okRead = (r: Route, status: number) => (r.path().endsWith('/invitations') && r.path() === '/api/invitations' ? [200, 409] : [200]).includes(status)

  it('a token and an agent read what the person may, and a session-only read is refused them', async () => {
    for (const [name, token] of principals().tokens) {
      for (const r of routes().filter((x) => x.read)) {
        const res = await call(r, token)
        if (r.sessionOnly) {
          expect(res.status, `${name} ${r.path()}`).toBe(403)
          expect((await json<{ error: string }>(res)).error).toBe('session_required')
        } else {
          expect(okRead(r, res.status), `${name} ${r.method} ${r.path()} → ${res.status}`).toBe(true)
        }
      }
    }
  })

  it('an agent reads the organizations of its person, not its own id\'s', async () => {
    const { orgs } = await json<{ orgs: Array<{ slug: string; role: string }> }>(await app.get('/api/orgs', agent('agent-id-not-a-user', OWNER())))
    expect(orgs.map((o) => [o.slug, o.role])).toContainEqual(['acme', 'owner'])
    expect((await json<{ orgs: unknown[] }>(await app.get('/api/orgs', agent('agent-id-not-a-user', w.u.none)))).orgs).toEqual([])
  })

  it('a credential that may not read is 403 on every read', async () => {
    for (const [name, token] of principals().cannotRead) {
      for (const r of routes().filter((x) => x.read)) {
        const res = await call(r, token)
        expect(res.status, `${name} ${r.path()}`).toBe(403)
      }
    }
  })

  it('a credential bound to another organization: 404 for that organization, an empty list of its own', async () => {
    for (const [name, token] of principals().otherOrg) {
      for (const r of routes().filter((x) => x.read && x.path().includes('/orgs/acme'))) {
        const res = await call(r, token)
        expect(res.status, `${name} ${r.path()}`).toBe(404)
      }
      const { orgs } = await json<{ orgs: unknown[] }>(await app.get('/api/orgs', token))
      expect(orgs, name).toEqual([])
    }
  })

  it('bound to the right organization (by id, slug or short id) it reads it; the list is that one only', async () => {
    const other = await app.send('POST', '/api/orgs', { name: 'Second', slug: 'second' }, session(OWNER()))
    expect(other.status).toBe(201)
    for (const ref of [w.acme.id, w.acme.slug, w.acme.short_id]) {
      const t = agent('a', OWNER(), { org: ref })
      expect((await app.get(`/api/orgs/${w.acme.slug}/members`, t)).status, ref).toBe(200)
      expect((await app.get(`/api/orgs/${w.acme.id}`, t)).status, ref).toBe(200)
      expect((await app.get('/api/orgs/second', t)).status, ref).toBe(404)
      expect((await json<{ orgs: Array<{ slug: string }> }>(await app.get('/api/orgs', t))).orgs.map((o) => o.slug), ref).toEqual(['acme'])
    }
  })

  it('an organization that does not exist is the same 404 for everybody', async () => {
    for (const [, token] of [...principals().tokens, ...principals().otherOrg]) {
      expect((await app.get('/api/orgs/no-such-org', token)).status).toBe(404)
    }
  })

  it('a stranger agent (its person is in no organization) sees none', async () => {
    expect((await app.get('/api/orgs/acme', agent('a', w.u.none))).status).toBe(404)
    expect((await json<{ orgs: unknown[] }>(await app.get('/api/orgs', agent('a', w.u.none)))).orgs).toEqual([])
  })
})

describe('service callers keep what they had', () => {
  it('read an organization and a scope by name, list every org, write memberships when named', async () => {
    const svc = service('some-service')
    expect((await app.get(`/api/orgs/${w.acme.slug}`, svc)).status).toBe(200)
    expect((await app.get(`${O}/scopes/${w.acme.project}`, svc)).status).toBe(200)
    expect((await app.get('/_/all-orgs', svc)).status).toBe(200)
    expect((await app.post(`${O}/members`, { user_id: 'u-svc', role: 'member' }, svc)).status).toBe(403)
    process.env['ORG_MEMBERSHIP_WRITERS'] = 'zone9-api'
    try {
      expect((await app.post(`${O}/members`, { user_id: 'u-svc', role: 'member' }, service('zone9-api'))).status).toBe(201)
      expect((await app.del(`${O}/members/u-svc`, service('zone9-api'))).status).toBe(200)
    } finally { delete process.env['ORG_MEMBERSHIP_WRITERS'] }
  })

  it('a service is not a person: members are its own list (empty) and the rest is refused as before', async () => {
    const svc = service('some-service')
    expect((await json<{ orgs: unknown[] }>(await app.get('/api/orgs', svc))).orgs).toEqual([])
    expect((await app.get(`${O}/members`, svc)).status).toBe(403)
  })

  it('the registry is read by services too, and a machine does not read it', async () => {
    expect((await app.get('/api/apps', service('x'))).status).toBe(200)
    expect((await app.get('/api/apps', machine('k', { org: w.acme.id, role: 'owner' }))).status).toBe(403)
  })

  it('registering an app is still the app\'s own service only', async () => {
    const m = { name: 'zed', origin: 'https://zed.test', actions: { a: 'viewer' } }
    expect((await app.post('/_/apps/register', m, service('zed'))).status).toBe(201)
    expect((await app.post('/_/apps/register', m, service('other'))).status).toBe(403)
    for (const t of [session(OWNER()), humanToken(OWNER()), agent('a', OWNER()), machine('k', { org: w.acme.id, role: 'owner' })]) {
      expect((await app.post('/_/apps/register', m, t)).status).toBe(403)
    }
  })
})

describe('the old mounts are guarded the same way', () => {
  it('/orgs and /v1/orgs: an agent cannot write, a machine is nobody', async () => {
    for (const base of ['/orgs', '/v1/orgs']) {
      expect((await app.send('POST', `${base}/acme/members`, { user_id: 'x', role: 'owner' }, agent('a', OWNER()))).status).toBe(403)
      expect((await app.get(`${base}`, machine('k', { org: w.acme.id, role: 'owner' }))).status).toBe(403)
      expect((await app.get(`${base}`, agent('a', OWNER()))).status).toBe(200)
    }
  })
})
