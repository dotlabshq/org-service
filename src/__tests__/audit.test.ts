/**
 * Step 5a (workspace ADR 0004 §6): every event says who caused it. For each
 * write route, each kind of principal that can reach it, the stored event is
 * read back raw and its `actor` and the whole `metadata.audit` are asserted.
 * Principals that cannot reach a route write nothing; that is asserted in
 * routes-principals.test.ts and, for the denial log, here.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bootTestFoldBase, makeTestApp, makeToken, type TestFoldBase } from './setup.js'
import { agent, eventually, humanToken, json, machine, service, session, type App } from './kit.js'

let fb: TestFoldBase
let app: App
let reqN = 0
const saved = { ...process.env }
const OWNER = 'u-owner'

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { app = await makeTestApp(fb) })
afterEach(() => { process.env = { ...saved } })

type Ev = { type: string; streamId: string; actor?: string; payload: Record<string, any>; metadata?: { audit?: Record<string, unknown> }; correlationId?: string }

async function call(method: string, path: string, token: string, body?: unknown) {
  const id = `req-audit-${String(++reqN).padStart(4, '0')}`
  const res = await app.app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Request-Id': id },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  return { res, id, status: res.status }
}
const all = async () => (await app.raw().readAll({ limit: 100_000 })) as unknown as Ev[]
const ofType = async (type: string) => (await all()).filter((e) => e.type === type)
const lastOf = async (type: string) => (await ofType(type)).at(-1)!

const human = (id: string, req: string, org?: string) => ({
  actor: `user:${id}`,
  audit: { kind: 'human', actor: `user:${id}`, actor_id: id, via: 'session', client: 'api', request_id: req, ...(org ? { org_id: org } : {}) },
})
const svc = (name: string, req: string, org?: string) => ({
  actor: `service:${name}`,
  audit: { kind: 'service', actor: `service:${name}`, actor_id: name, via: 'client', client: 'api', request_id: req, ...(org ? { org_id: org } : {}) },
})
const expectAudit = (ev: Ev, want: { actor: string; audit: Record<string, unknown> }, req: string) => {
  expect(ev.actor).toBe(want.actor)
  expect(ev.metadata?.audit).toEqual(want.audit)
  expect(ev.correlationId).toBe(req)
}

async function makeOrg(owner = OWNER, slug = 'acme') {
  const r = await call('POST', '/api/orgs', session(owner), { name: 'Acme', slug })
  expect(r.status).toBe(201)
  return { id: (await json<{ org: { id: string } }>(r.res)).org.id, req: r.id }
}

describe('organizations', () => {
  it('POST /orgs: the org, the owner\'s membership and the default scopes are all the signed-in person\'s', async () => {
    const { req } = await makeOrg()
    const want = human(OWNER, req)
    for (const type of ['OrgCreated', 'MemberAdded', 'ScopeCreated']) {
      const evs = await ofType(type)
      expect(evs.length, type).toBeGreaterThan(0)
      for (const ev of evs) expectAudit(ev, want, req)
    }
    expect((await ofType('ScopeCreated')).length).toBe(3)
  })

  it('PATCH, metadata set and unset, DELETE: the person\'s envelope with the organization', async () => {
    const { id } = await makeOrg()
    const a = await call('PATCH', '/api/orgs/acme', session(OWNER), { name: 'Acme Inc' })
    expect(a.status).toBe(200)
    expectAudit(await lastOf('OrgUpdated'), human(OWNER, a.id, id), a.id)
    const b = await call('PATCH', '/api/orgs/acme/metadata', session(OWNER), { plan: 'pro' })
    expect(b.status).toBe(200)
    expectAudit(await lastOf('OrgUpdated'), human(OWNER, b.id, id), b.id)
    const c = await call('DELETE', '/api/orgs/acme/metadata/plan', session(OWNER))
    expect(c.status).toBe(200)
    expectAudit(await lastOf('OrgUpdated'), human(OWNER, c.id, id), c.id)
    const d = await call('DELETE', '/api/orgs/acme', session(OWNER))
    expect(d.status).toBe(200)
    // The archive writes the scopes', the memberships' and the org's own end: every one is this request.
    for (const type of ['ScopeArchived', 'MemberRemoved', 'OrgArchived']) {
      const evs = await ofType(type)
      expect(evs.length, type).toBeGreaterThan(0)
      for (const ev of evs) expectAudit(ev, human(OWNER, d.id, id), d.id)
    }
  })
})

describe('members', () => {
  it('add, change role, remove: a signed-in admin; an organization key never reaches here', async () => {
    const { id } = await makeOrg()
    const add = await call('POST', '/api/orgs/acme/members', session(OWNER), { user_id: 'u-1', role: 'member' })
    expect(add.status).toBe(201)
    expectAudit(await lastOf('MemberAdded'), human(OWNER, add.id, id), add.id)
    const role = await call('PATCH', '/api/orgs/acme/members/u-1', session(OWNER), { role: 'admin' })
    expect(role.status).toBe(200)
    expectAudit(await lastOf('MemberRoleChanged'), human(OWNER, role.id, id), role.id)
    const rm = await call('DELETE', '/api/orgs/acme/members/u-1', session(OWNER))
    expect(rm.status).toBe(200)
    expectAudit(await lastOf('MemberRemoved'), human(OWNER, rm.id, id), rm.id)
  })

  it('a service named in ORG_MEMBERSHIP_WRITERS writes as itself: service:<name>', async () => {
    process.env['ORG_MEMBERSHIP_WRITERS'] = 'zone9-api'
    const { id } = await makeOrg()
    const add = await call('POST', '/api/orgs/acme/members', service('zone9-api'), { user_id: 'u-2', role: 'viewer' })
    expect(add.status).toBe(201)
    expectAudit(await lastOf('MemberAdded'), svc('zone9-api', add.id, id), add.id)
    const role = await call('PATCH', '/api/orgs/acme/members/u-2', service('zone9-api'), { role: 'member' })
    expect(role.status).toBe(200)
    expectAudit(await lastOf('MemberRoleChanged'), svc('zone9-api', role.id, id), role.id)
    const rm = await call('DELETE', '/api/orgs/acme/members/u-2', service('zone9-api'))
    expect(rm.status).toBe(200)
    expectAudit(await lastOf('MemberRemoved'), svc('zone9-api', rm.id, id), rm.id)
  })

  it('anybody else (token, agent, key, an unnamed service) is refused and writes nothing', async () => {
    await makeOrg()
    const n = (await all()).length
    for (const token of [humanToken(OWNER), agent('agt-1', OWNER), machine('key-1', { org: 'acme', role: 'admin' }), service('other')]) {
      expect((await call('POST', '/api/orgs/acme/members', token, { user_id: 'u-3', role: 'member' })).status).toBeGreaterThanOrEqual(400)
    }
    expect((await all()).length).toBe(n)
  })
})

describe('invitations', () => {
  it('create, re-issue at another role, revoke: the inviting person, and `invited_by` is their id', async () => {
    const { id } = await makeOrg()
    const a = await call('POST', '/api/orgs/acme/invitations', session(OWNER), { email: 'new@acme.test', role: 'member' })
    expect(a.status).toBe(201)
    const created = await lastOf('InvitationCreated')
    expectAudit(created, human(OWNER, a.id, id), a.id)
    expect(created.payload).toMatchObject({ org_id: id, email: 'new@acme.test', role: 'member', invited_by: OWNER })
    const b = await call('POST', '/api/orgs/acme/invitations', session(OWNER), { email: 'new@acme.test', role: 'admin' })
    expect(b.status).toBe(201)
    expectAudit(await lastOf('InvitationRevoked'), human(OWNER, b.id, id), b.id)
    expectAudit(await lastOf('InvitationCreated'), human(OWNER, b.id, id), b.id)
    const invitation = (await json<{ invitation: { id: string } }>(b.res)).invitation.id
    const c = await call('DELETE', `/api/orgs/acme/invitations/${invitation}`, session(OWNER))
    expect(c.status).toBe(200)
    expectAudit(await lastOf('InvitationRevoked'), human(OWNER, c.id, id), c.id)
  })

  it('accept and decline: the invitee\'s own session, and the membership it makes is theirs too', async () => {
    await makeOrg()
    const inv = async (email: string) =>
      (await json<{ invitation: { id: string } }>((await call('POST', '/api/orgs/acme/invitations', session(OWNER), { email, role: 'member' })).res)).invitation.id
    const yes = await inv('yes@x.test')
    const no = await inv('no@x.test')
    const accept = await call('POST', `/api/invitations/${yes}/accept`, makeToken('u-yes', 'yes@x.test'))
    expect(accept.status).toBe(201)
    expectAudit(await lastOf('InvitationAccepted'), human('u-yes', accept.id), accept.id)
    const added = (await ofType('MemberAdded')).find((e) => e.payload['user_id'] === 'u-yes')!
    expectAudit(added, human('u-yes', accept.id), accept.id)
    const decline = await call('POST', `/api/invitations/${no}/decline`, makeToken('u-no', 'no@x.test'))
    expect(decline.status).toBe(200)
    expectAudit(await lastOf('InvitationDeclined'), human('u-no', decline.id), decline.id)
  })
})

describe('scopes', () => {
  it('workspace, project and environment: create, update, archive, each by the signed-in person', async () => {
    const { id } = await makeOrg()
    const S = session(OWNER)
    const ws = await call('POST', '/api/orgs/acme/workspaces', S, { name: 'Ops' })
    expect(ws.status).toBe(201)
    // The workspace and the project and environment it provisions: one request.
    const made = (await ofType('ScopeCreated')).filter((e) => e.correlationId === ws.id)
    expect(made.map((e) => e.payload['kind']).sort()).toEqual(['environment', 'project', 'workspace'])
    for (const ev of made) expectAudit(ev, human(OWNER, ws.id, id), ws.id)
    const upd = await call('PATCH', '/api/orgs/acme/workspaces/ops', S, { name: 'Operations', is_default: false })
    expect(upd.status).toBe(200)
    expectAudit(await lastOf('ScopeUpdated'), human(OWNER, upd.id, id), upd.id)
    const proj = await call('POST', '/api/orgs/acme/workspaces/ops/projects', S, { name: 'Billing' })
    expect(proj.status).toBe(201)
    expectAudit((await ofType('ScopeCreated')).find((e) => e.correlationId === proj.id)!, human(OWNER, proj.id, id), proj.id)
    const env = await call('POST', '/api/orgs/acme/workspaces/ops/projects/billing/envs', S, { name: 'Staging' })
    expect(env.status).toBe(201)
    expectAudit(await lastOf('ScopeCreated'), human(OWNER, env.id, id), env.id)
    const e2 = await call('PATCH', '/api/orgs/acme/workspaces/ops/projects/billing/envs/staging', S, { name: 'Stage' })
    expect(e2.status).toBe(200)
    expectAudit(await lastOf('ScopeUpdated'), human(OWNER, e2.id, id), e2.id)
    const rmEnv = await call('DELETE', '/api/orgs/acme/workspaces/ops/projects/billing/envs/staging', S)
    expect(rmEnv.status).toBe(200)
    expectAudit(await lastOf('ScopeArchived'), human(OWNER, rmEnv.id, id), rmEnv.id)
    const rmProj = await call('DELETE', '/api/orgs/acme/workspaces/ops/projects/billing', S)
    expect(rmProj.status).toBe(200)
    expectAudit(await lastOf('ScopeArchived'), human(OWNER, rmProj.id, id), rmProj.id)
    const rmWs = await call('DELETE', '/api/orgs/acme/workspaces/ops', S)
    expect(rmWs.status).toBe(200)
    for (const ev of (await ofType('ScopeArchived')).filter((e) => e.correlationId === rmWs.id)) expectAudit(ev, human(OWNER, rmWs.id, id), rmWs.id)
  })

  it('an update that names is_default really sets it (it used to be dropped on the way to the store)', async () => {
    await makeOrg()
    const S = session(OWNER)
    await call('POST', '/api/orgs/acme/workspaces', S, { name: 'Ops' })
    const upd = await call('PATCH', '/api/orgs/acme/workspaces/ops', S, { is_default: true })
    expect((await json<{ workspace: { is_default: boolean } }>(upd.res)).workspace.is_default).toBe(true)
  })
})

describe('app registration', () => {
  it('an app registers itself: AppRegistered and every PolicyDeclared say service:<app>', async () => {
    const manifest = { name: 'quillpath', origin: 'http://quillpath.test', actions: { 'deal.read': { min_role: 'viewer', access: 'read' }, 'deal.write': 'member' } }
    const r = await call('POST', '/_/apps/register', service('quillpath'), manifest)
    expect(r.status).toBe(201)
    const want = svc('quillpath', r.id)
    expectAudit(await lastOf('AppRegistered'), want, r.id)
    const declared = await ofType('PolicyDeclared')
    expect(declared).toHaveLength(2)
    for (const ev of declared) expectAudit(ev, want, r.id)
    // Changing one action and dropping the other: PolicyDeclared and PolicyRemoved, again the service.
    const r2 = await call('POST', '/_/apps/register', service('quillpath'), { ...manifest, actions: { 'deal.read': { min_role: 'member', access: 'read' } } })
    expect(r2.status).toBe(201)
    expectAudit(await lastOf('PolicyDeclared'), svc('quillpath', r2.id), r2.id)
    expectAudit(await lastOf('PolicyRemoved'), svc('quillpath', r2.id), r2.id)
  })

  it('a person, a key, an agent and another service are refused and write nothing', async () => {
    const n = (await all()).length
    const manifest = { name: 'quillpath', origin: 'http://quillpath.test', actions: { 'deal.read': 'viewer' } }
    for (const token of [session(OWNER), humanToken(OWNER), agent('agt-1', OWNER), machine('key-1', { org: 'o', role: 'admin' }), service('someone-else')]) {
      expect((await call('POST', '/_/apps/register', token, manifest)).status).toBe(403)
    }
    expect((await all()).length).toBe(n)
  })
})

describe('refused decisions record who asked, as who', () => {
  const manifest = { name: 'qp', origin: 'http://qp.test', actions: { 'deal.delete': { min_role: 'admin' }, 'x.noagent': { min_role: 'member', deny_kinds: ['agent', 'machine'] } } }
  let orgId: string
  beforeEach(async () => {
    orgId = (await makeOrg()).id
    await call('POST', '/_/apps/register', service('qp'), manifest)
  })
  const denied = async (token: string, action = 'deal.delete', body: Record<string, unknown> = {}) => {
    const r = await call('POST', '/api/authz/check', token, { app: 'qp', action, scope_id: 'acme', ...body })
    expect(r.status).toBe(200)
    expect((await json<{ allowed: boolean }>(r.res)).allowed).toBe(false)
    const ev = await eventually(async () => (await ofType('DecisionRefused')).find((e) => e.correlationId === r.id))
    return { ev, id: r.id }
  }
  const add = (user: string, role: string) => call('POST', '/api/orgs/acme/members', session(OWNER), { user_id: user, role })

  it('a signed-in member: the event is theirs, via session, with the organization', async () => {
    await add('u-m', 'member')
    const { ev, id } = await denied(session('u-m'))
    expectAudit(ev, human('u-m', id, orgId), id)
    expect(ev.payload).toMatchObject({ app: 'qp', action: 'deal.delete', scope_id: 'acme', org_id: orgId, reason: 'insufficient_role', kind: 'human', actor: 'user:u-m', actor_id: 'u-m', via: 'session', on_behalf_of: null, credential_id: null, request_id: id })
  })

  it('the same person through a token: via token and the credential id', async () => {
    await add('u-m', 'member')
    const { ev, id } = await denied(humanToken('u-m'))
    expectAudit(ev, { actor: 'user:u-m', audit: { kind: 'human', actor: 'user:u-m', actor_id: 'u-m', via: 'token', credential_id: 'tok_1', client: 'api', request_id: id, org_id: orgId } }, id)
    expect(ev.payload).toMatchObject({ via: 'token', credential_id: 'tok_1' })
  })

  it('an agent: actor agent:…, on behalf of its person', async () => {
    await add('u-m', 'member')
    const { ev, id } = await denied(agent('agt-1', 'u-m'), 'x.noagent')
    expect(ev.actor).toMatch(/^agent:/)
    expect(ev.metadata?.audit).toEqual({
      kind: 'agent', actor: ev.actor, actor_id: 'agt-1', via: 'token', on_behalf_of: 'user:u-m', credential_id: 'tok_2', client: 'api', request_id: id, org_id: orgId,
    })
    expect(ev.payload).toMatchObject({ reason: 'kind_not_allowed', kind: 'agent', actor_id: 'agt-1', on_behalf_of: 'user:u-m', credential_id: 'tok_2' })
  })

  it('a machine: machine:<key>@<org>, via key, bound to its organization', async () => {
    const { ev, id } = await denied(machine('key-1', { org: orgId, role: 'admin' }), 'x.noagent')
    expect(ev.actor).toBe(`machine:key-1@${orgId}`)
    expect(ev.metadata?.audit).toEqual({
      kind: 'machine', actor: `machine:key-1@${orgId}`, actor_id: 'key-1', via: 'key', credential_id: 'key-1', client: 'api', request_id: id, org_id: orgId,
    })
  })

  it('a service asking about a person: the event is the service\'s; the payload says whom it asked about', async () => {
    await add('u-m', 'member')
    const { ev, id } = await denied(service('qp'), 'deal.delete', { user_id: 'u-m' })
    expectAudit(ev, svc('qp', id, orgId), id)
    expect(ev.payload).toMatchObject({ kind: 'service', actor: 'service:qp', actor_id: 'qp', via: 'client' })
  })
})
