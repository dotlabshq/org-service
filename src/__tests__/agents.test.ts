/**
 * An agent's standing in an organization (0.17, role-agents design §6), and
 * resolving people by name or email (R7).
 *
 * The rules, stated:
 *  · policy `open` (the default) is what there was before: a member's agents
 *    work with the member's role, and the only trace is one `AgentSeen` per
 *    (organization, agent), never one per call;
 *  · under `member` an agent works once an owner or admin allowed its
 *    person's agents, or approved it; under `agent` once it is approved;
 *  · a suspended agent has role `none` and the refusal says
 *    `agent_suspended`; one that waits says `agent_pending_approval`;
 *  · only an owner or admin who signed in decides anything, and every refusal
 *    stores nothing;
 *  · resolving names looks at this organization's members and nobody else.
 */
import { createServer, type Server } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { resetAuthExchange } from '@baseworks/auth/hono'
import { JWT_SECRET, bootTestFoldBase, makeServiceToken, makeTestApp, type TestFoldBase } from './setup.js'
import { agent, humanToken, json, legacyAssistant, machine, service, session, type App } from './kit.js'
import { Hono } from 'hono'
import { requireAuth } from '@baseworks/auth/hono'
import { requireOrg } from '../../clients/ts/src/hono.js'
import { createOrgClient } from '../../clients/ts/src/client.js'
import { registerDefinitions } from '../app.js'
import { principalOf } from '@baseworks/auth/principal'
import { actOf } from '../lib/act.js'
import { resetIdentityCache } from '../lib/identity.js'
import { createStore, type Principal } from '../store.js'

let fb: TestFoldBase
let app: App
let orgId: string
let reqN = 0
const saved = { ...process.env }
const OWNER = 'u-owner'
const QUILLPATH = makeServiceToken('quillpath')
const MANIFEST = { name: 'quillpath', origin: 'https://quillpath.example', actions: { 'deal.read': { min_role: 'viewer', access: 'read' }, 'deal.create': 'member' } }

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  app = await makeTestApp(fb)
  orgId = (await json<{ org: { id: string } }>(await app.post('/api/orgs', { name: 'Acme', slug: 'acme' }, session(OWNER)))).org.id
  for (const [user, role] of [['u-admin', 'admin'], ['u-member', 'member'], ['u-member2', 'member'], ['u-viewer', 'viewer']] as const) {
    await app.post('/api/orgs/acme/members', { user_id: user, role }, session(OWNER))
  }
  expect((await app.post('/_/apps/register', MANIFEST, QUILLPATH)).status).toBe(201)
})
afterEach(() => { process.env = { ...saved } })

type Ev = { type: string; streamId: string; actor?: string; payload: Record<string, any>; metadata?: { audit?: Record<string, unknown> }; correlationId?: string }
const all = async () => (await app.raw().readAll({ limit: 100_000 })) as unknown as Ev[]
const ofType = async (...types: string[]) => (await all()).filter((e) => types.includes(e.type))
const count = async () => (await all()).length

async function call(method: string, path: string, token: string, body?: unknown) {
  const id = `req-agents-${String(++reqN).padStart(4, '0')}`
  const res = await app.app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Request-Id': id },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  return { res, id, status: res.status }
}

const perms = async (token: string) => json<{ role: string; permissions: string[]; reason?: string }>(
  await app.post('/api/authz/permissions', { app: 'quillpath', scope_id: orgId }, token))
const check = async (token: string, action = 'deal.create') => json<{ allowed: boolean; role: string; reason?: string }>(
  await app.post('/api/authz/check', { app: 'quillpath', action, scope_id: orgId }, token))
const policy = (value: string) => call('PUT', '/api/orgs/acme/agent-policy', session(OWNER), { agent_policy: value })

const SOFTWARE = agent('ag-software', 'u-member')

describe('policy open: what there was before, and one line in the log', () => {
  it('a member\'s agent works with the member\'s role, and is written down once, not per call', async () => {
    const before = await count()
    for (let i = 0; i < 4; i++) {
      expect(await perms(SOFTWARE)).toMatchObject({ role: 'member', permissions: ['deal.create', 'deal.read'] })
      expect((await check(SOFTWARE)).allowed).toBe(true)
    }
    const seen = await ofType('AgentSeen')
    expect(await count()).toBe(before + 1)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.payload).toMatchObject({ org_id: orgId, agent_id: 'ag-software', actor: 'agent:ag-software@u-member', owner_id: 'u-member', state: 'seen' })
  })

  it('the stored actor and audit say which agent asked, for whom, and in which request', async () => {
    const { id } = await call('POST', '/api/authz/permissions', SOFTWARE, { app: 'quillpath', scope_id: orgId })
    const [ev] = await ofType('AgentSeen')
    expect(ev!.actor).toBe('agent:ag-software@u-member')
    expect(ev!.metadata?.audit).toEqual({
      kind: 'agent', actor: 'agent:ag-software@u-member', actor_id: 'ag-software', via: 'token', on_behalf_of: 'user:u-member',
      credential_id: 'tok_2', client: 'api', request_id: id, org_id: orgId,
    })
    expect(ev!.correlationId).toBe(id)
  })

  it('the role question an agent\'s product asks is answered the same, and notes it too', async () => {
    const res = await app.get(`/api/authz/role?scope=${orgId}`, SOFTWARE)
    expect(await json(res)).toMatchObject({ role: 'member' })
    expect(await ofType('AgentSeen')).toHaveLength(1)
  })

  it('nobody but a member\'s agent is noted: a stranger\'s agent, a person, a machine leave nothing', async () => {
    const before = await count()
    expect((await perms(agent('ag-x', 'u-stranger'))).role).toBe('none')
    expect((await perms(session('u-member'))).role).toBe('member')
    expect((await perms(machine('k1', { org: orgId, role: 'admin' }))).role).toBe('admin')
    expect(await count()).toBe(before)
  })

  it('an organization that never chose is open, and says so', async () => {
    const r = await json<{ agent_policy: string; agents: unknown[] }>(await app.get('/api/orgs/acme/agents', session(OWNER)))
    expect(r).toMatchObject({ agent_policy: 'open', agents: [] })
  })
})

describe('policy agent: each agent waits for approval', () => {
  beforeEach(async () => { expect((await policy('agent')).status).toBe(200) })

  it('is pending: role none, the refusal says why, nothing may be done', async () => {
    expect(await perms(SOFTWARE)).toEqual({ app: 'quillpath', scope_id: orgId, role: 'none', permissions: [], reason: 'agent_pending_approval' })
    expect(await check(SOFTWARE)).toMatchObject({ allowed: false, role: 'none', reason: 'agent_pending_approval' })
    expect(await check(SOFTWARE, 'deal.read')).toMatchObject({ allowed: false, reason: 'agent_pending_approval' })
    expect(await json(await app.get(`/api/authz/role?scope=${orgId}`, SOFTWARE))).toEqual({ role: 'none', reason: 'agent_pending_approval' })
    const [seen] = await ofType('AgentSeen')
    expect(seen!.payload.state).toBe('pending')
    expect(await ofType('AgentSeen')).toHaveLength(1)
  })

  it('works once an owner approves it, and the person is not touched', async () => {
    await perms(SOFTWARE)
    const { res, id } = await call('POST', '/api/orgs/acme/agents/ag-software/approve', session(OWNER))
    expect(res.status).toBe(200)
    expect(await perms(SOFTWARE)).toMatchObject({ role: 'member', permissions: ['deal.create', 'deal.read'] })
    expect((await perms(agent('ag-other', 'u-member'))).reason).toBe('agent_pending_approval')
    const [ev] = await ofType('AgentApproved')
    expect(ev!.actor).toBe(`user:${OWNER}`)
    expect(ev!.payload).toEqual({ state: 'approved', at: expect.any(Number) })
    expect(ev!.metadata?.audit).toEqual({ kind: 'human', actor: `user:${OWNER}`, actor_id: OWNER, via: 'session', client: 'api', request_id: id, org_id: orgId })
  })

  it('an organization that is not asking (open again) lets a pending agent in, with no event', async () => {
    await perms(SOFTWARE)
    await policy('open')
    const before = await count()
    expect((await perms(SOFTWARE)).role).toBe('member')
    expect(await count()).toBe(before)
  })
})

describe('policy member: an owner or admin allows a member\'s agents once', () => {
  beforeEach(async () => { expect((await policy('member')).status).toBe(200) })

  it('waits until the member\'s agents are allowed; then every agent of that member works, and no other member\'s', async () => {
    expect((await perms(SOFTWARE)).reason).toBe('agent_pending_approval')
    const { res, id } = await call('POST', '/api/orgs/acme/members/u-member/agents', session('u-admin'))
    expect(res.status).toBe(200)
    expect(await perms(SOFTWARE)).toMatchObject({ role: 'member' })
    expect(await perms(agent('ag-platform', 'u-member'))).toMatchObject({ role: 'member' })
    expect((await perms(agent('ag-theirs', 'u-member2'))).reason).toBe('agent_pending_approval')
    const [ev] = await ofType('MemberAgentsAllowed')
    expect(ev!.actor).toBe('user:u-admin')
    expect(ev!.payload).toEqual({ org_id: orgId, user_id: 'u-member', at: expect.any(Number) })
    expect(ev!.metadata?.audit).toEqual({ kind: 'human', actor: 'user:u-admin', actor_id: 'u-admin', via: 'session', client: 'api', request_id: id, org_id: orgId })
  })

  it('stops again when the allowance is taken back; allowing twice or taking back twice writes nothing', async () => {
    await call('POST', '/api/orgs/acme/members/u-member/agents', session(OWNER))
    const n = await count()
    await call('POST', '/api/orgs/acme/members/u-member/agents', session(OWNER))
    expect(await count()).toBe(n)
    expect((await call('DELETE', '/api/orgs/acme/members/u-member/agents', session(OWNER))).status).toBe(200)
    expect((await perms(SOFTWARE)).reason).toBe('agent_pending_approval')
    const m = await count()
    await call('DELETE', '/api/orgs/acme/members/u-member/agents', session(OWNER))
    expect(await count()).toBe(m)
    expect((await call('POST', '/api/orgs/acme/members/u-member/agents', session(OWNER))).status).toBe(200)
    expect((await perms(SOFTWARE)).role).toBe('member')
  })

  it('a person who is not a member has no agents to allow: 404, nothing stored', async () => {
    const before = await count()
    expect((await call('POST', '/api/orgs/acme/members/u-nobody/agents', session(OWNER))).status).toBe(404)
    expect(await count()).toBe(before)
  })
})

describe('owners\' and admins\' agents start approved where approval is asked for', () => {
  const stateOf = async (id: string) => (await json<{ agents: Array<{ agent_id: string; state: string }> }>(await app.get('/api/orgs/acme/agents', session(OWNER)))).agents.find((a) => a.agent_id === id)?.state
  for (const chosen of ['member', 'agent']) {
    it(`under ${chosen}: an owner's and an admin's agent work at once, a member's waits; a demotion changes only agents first seen after it`, async () => {
      await policy(chosen)
      expect((await perms(agent('ag-o', OWNER))).role).toBe('owner')
      expect((await perms(agent('ag-a', 'u-admin'))).role).toBe('admin')
      expect((await perms(SOFTWARE)).reason).toBe('agent_pending_approval')
      expect(await stateOf('ag-o')).toBe('approved')
      expect(await stateOf('ag-a')).toBe('approved')
      const seen = await ofType('AgentSeen')
      expect(seen.map((e) => [e.payload.agent_id, e.payload.state]).sort()).toEqual([['ag-a', 'approved'], ['ag-o', 'approved'], ['ag-software', 'pending']])

      expect((await call('PATCH', '/api/orgs/acme/members/u-admin', session(OWNER), { role: 'member' })).status).toBe(200)
      expect((await perms(agent('ag-a', 'u-admin'))).role).toBe('member') // already approved, stays so
      expect((await perms(agent('ag-a2', 'u-admin'))).reason).toBe('agent_pending_approval') // first seen after
      expect(await stateOf('ag-a2')).toBe('pending')
    })
  }

  it('under open nothing changes: every agent is simply seen', async () => {
    await perms(agent('ag-o', OWNER))
    expect(await stateOf('ag-o')).toBe('seen')
  })
})

describe('suspending, under every policy', () => {
  for (const chosen of ['open', 'member', 'agent']) {
    it(`under ${chosen}: a suspended agent is refused here with agent_suspended and works as soon as it is approved again`, async () => {
      await policy(chosen)
      await call('POST', '/api/orgs/acme/members/u-member/agents', session(OWNER))
      await call('POST', '/api/orgs/acme/agents/ag-software/approve', session(OWNER)).catch(() => undefined)
      await perms(SOFTWARE) // seen
      await call('POST', '/api/orgs/acme/agents/ag-software/approve', session(OWNER))
      expect((await perms(SOFTWARE)).role).toBe('member')

      const { res, id } = await call('POST', '/api/orgs/acme/agents/ag-software/suspend', session('u-admin'))
      expect(res.status).toBe(200)
      expect(await perms(SOFTWARE)).toMatchObject({ role: 'none', permissions: [], reason: 'agent_suspended' })
      expect(await check(SOFTWARE, 'deal.read')).toMatchObject({ allowed: false, reason: 'agent_suspended' })
      expect(await json(await app.get(`/api/authz/role?scope=${orgId}`, SOFTWARE))).toEqual({ role: 'none', reason: 'agent_suspended' })
      // the person and the person's other agents are not touched
      expect((await perms(session('u-member'))).role).toBe('member')
      if (chosen !== 'agent') expect((await perms(agent('ag-other', 'u-member'))).role).toBe('member')

      const [ev] = await ofType('AgentSuspended')
      expect(ev!.actor).toBe('user:u-admin')
      expect(ev!.payload).toEqual({ state: 'suspended', at: expect.any(Number) })
      expect(ev!.metadata?.audit).toEqual({ kind: 'human', actor: 'user:u-admin', actor_id: 'u-admin', via: 'session', client: 'api', request_id: id, org_id: orgId })

      await call('POST', '/api/orgs/acme/agents/ag-software/approve', session('u-admin'))
      expect((await perms(SOFTWARE)).role).toBe('member')
    })
  }

  it('suspending is per organization: the same agent keeps working in another', async () => {
    const other = (await json<{ org: { id: string } }>(await app.post('/api/orgs', { name: 'Globex', slug: 'globex' }, session('u-globex')))).org.id
    await app.post('/api/orgs/globex/members', { user_id: 'u-member', role: 'member' }, session('u-globex'))
    await perms(SOFTWARE)
    await app.post('/api/authz/permissions', { app: 'quillpath', scope_id: other }, SOFTWARE)
    await call('POST', '/api/orgs/acme/agents/ag-software/suspend', session(OWNER))
    expect((await perms(SOFTWARE)).reason).toBe('agent_suspended')
    expect((await json<{ role: string }>(await app.post('/api/authz/permissions', { app: 'quillpath', scope_id: other }, SOFTWARE))).role).toBe('member')
  })

  it('a suspended agent is refused at org-service\'s own pages too, with the code, and a person is not', async () => {
    await perms(SOFTWARE)
    await call('POST', '/api/orgs/acme/agents/ag-software/suspend', session(OWNER))
    const members = await call('GET', '/api/orgs/acme/members', SOFTWARE)
    expect(members.status).toBe(403)
    expect(await json(members.res)).toMatchObject({ error: 'agent_suspended' })
    expect((await call('POST', '/api/orgs/acme/members/resolve', SOFTWARE, { refs: ['x'] })).status).toBe(403)
    expect((await call('GET', '/api/orgs/acme/members', session('u-member'))).status).toBe(200)
  })

  it('suspending an agent never seen, or approving one never seen: 404 and nothing stored', async () => {
    const before = await count()
    expect((await call('POST', '/api/orgs/acme/agents/ag-ghost/suspend', session(OWNER))).status).toBe(404)
    expect((await call('POST', '/api/orgs/acme/agents/ag-ghost/approve', session(OWNER))).status).toBe(404)
    expect(await count()).toBe(before)
  })

  it('the same decision twice writes one event', async () => {
    await perms(SOFTWARE)
    await call('POST', '/api/orgs/acme/agents/ag-software/suspend', session(OWNER))
    await call('POST', '/api/orgs/acme/agents/ag-software/suspend', session(OWNER))
    expect(await ofType('AgentSuspended')).toHaveLength(1)
  })
})

describe('act: the connection behind a role agent is checked too', () => {
  // `@baseworks/auth` 2.3.0 has no `act` on a principal, so a token cannot carry
  // one yet; the store is asked directly with the principal wave 2 will produce.
  let store: ReturnType<typeof createStore>
  beforeEach(async () => {
    const client = new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: app.tenant })
    await registerDefinitions(client)
    store = createStore(client)
  })

  const through = (agentId: string, connection: { id: string; actor: string } | undefined): Principal => ({
    kind: 'person', user_id: 'u-member', credential: { kind: 'token' },
    who: { kind: 'agent', actor: `agent:${agentId}@u-member`, actor_id: agentId, on_behalf_of: 'user:u-member', via: 'oauth', ...(connection ? { act: connection } : {}) },
  })
  const asked = (principal: Principal) => store.permissions({ app: 'quillpath', scope_id: orgId, principal })
  const CONNECTION = { id: 'ag-claude-code', actor: 'agent:claude-code@u-member' }

  it('works when neither is suspended, and the connection is written down as well', async () => {
    expect(await asked(through('ag-software', CONNECTION))).toMatchObject({ role: 'member' })
    const seen = (await ofType('AgentSeen')).map((e) => e.payload.agent_id).sort()
    expect(seen).toEqual(['ag-claude-code', 'ag-software'])
  })

  it('a suspended connection stops every role it acts as', async () => {
    await asked(through('ag-software', CONNECTION))
    await call('POST', '/api/orgs/acme/agents/ag-claude-code/suspend', session(OWNER))
    expect(await asked(through('ag-software', CONNECTION))).toMatchObject({ role: 'none', reason: 'agent_suspended' })
    expect(await asked(through('ag-platform', CONNECTION))).toMatchObject({ role: 'none', reason: 'agent_suspended' })
    // the same role agent through another connection, or as itself, is not stopped
    expect(await asked(through('ag-software', undefined))).toMatchObject({ role: 'member' })
  })

  it('a suspended role agent stops, whatever connection it comes through', async () => {
    await asked(through('ag-software', CONNECTION))
    await call('POST', '/api/orgs/acme/agents/ag-software/suspend', session(OWNER))
    expect(await asked(through('ag-software', CONNECTION))).toMatchObject({ role: 'none', reason: 'agent_suspended' })
  })

  it('the connection is held only to not being suspended: under `agent` it needs no approval of its own', async () => {
    await policy('agent')
    await asked(through('ag-software', CONNECTION)) // writes both
    await call('POST', '/api/orgs/acme/agents/ag-software/approve', session(OWNER))
    expect(await asked(through('ag-software', CONNECTION))).toMatchObject({ role: 'member' })
  })

  it('through a real token: act.sub keys the connection\'s standing, and suspending it stops the call', async () => {
    const token = signHs256Jwt({
      sub: 'ag-software', type: 'assistant', kind: 'agent', via: 'oauth', actor: 'agent:software@u-member', on_behalf_of: 'user:u-member',
      credential_id: 'grant_1', act: { sub: 'ag-claude-code', actor: 'agent:claude-code@u-member' },
    } as never, JWT_SECRET, 3600)
    expect((await perms(token)).role).toBe('member')
    const seen = await ofType('AgentSeen')
    expect(seen.map((e) => e.payload.agent_id).sort()).toEqual(['ag-claude-code', 'ag-software'])
    expect(seen.find((e) => e.payload.agent_id === 'ag-claude-code')!.payload.actor).toBe('agent:claude-code@u-member')
    await call('POST', '/api/orgs/acme/agents/ag-claude-code/suspend', session(OWNER))
    expect(await perms(token)).toMatchObject({ role: 'none', reason: 'agent_suspended' })
  })

  it('actOf reads only what is plainly a connection and ignores the rest', () => {
    const claims = (act: unknown) => principalOf({ sub: 'a', type: 'assistant', kind: 'agent', via: 'oauth', on_behalf_of: 'user:basri', act })
    expect(actOf(claims({ actor: 'agent:claude-code@basri', sub: 'a1' }))).toEqual({ id: 'a1', actor: 'agent:claude-code@basri' })
    for (const junk of [undefined, null, 'agent:x@y', 7, {}, { actor: 'agent:claude-code@basri' }, { sub: 'a1', actor: 'user:basri' }, { sub: 'a1', actor: ['agent:a@b'] }]) expect(actOf(claims(junk))).toBeUndefined()
  })
})

describe('who decides: the write routes against every principal', () => {
  const routes = (): Array<{ method: string; path: string; body?: unknown }> => [
    { method: 'PUT', path: '/api/orgs/acme/agent-policy', body: { agent_policy: 'agent' } },
    { method: 'POST', path: '/api/orgs/acme/agents/ag-software/approve', body: {} },
    { method: 'POST', path: '/api/orgs/acme/agents/ag-software/suspend', body: {} },
    { method: 'POST', path: '/api/orgs/acme/members/u-member2/agents', body: {} },
    { method: 'DELETE', path: '/api/orgs/acme/members/u-member2/agents' },
  ]
  beforeEach(async () => { await perms(SOFTWARE) })

  const refused: Array<[string, () => string, number]> = [
    ['a member', () => session('u-member'), 403],
    ['a viewer', () => session('u-viewer'), 403],
    ['a stranger', () => session('u-stranger'), 403],
    ['the owner\'s API token', () => humanToken(OWNER, { access: ['read', 'write'] }), 403],
    ['the owner\'s agent', () => agent('ag-owner', OWNER, { access: ['read', 'write'] }), 403],
    ['the owner\'s legacy assistant', () => legacyAssistant(OWNER), 403],
    ['a machine admin of acme', () => machine('k1', { org: orgId, role: 'owner' }), 403],
    ['an agent with nobody behind it', () => agent('a0', undefined), 403],
    ['a service', () => service('quillpath'), 403],
  ]
  for (const [who, token, status] of refused) {
    it(`${who}: ${status} on every route, and nothing is stored`, async () => {
      const before = await count()
      for (const r of routes()) {
        const res = await call(r.method, r.path, token(), r.body)
        expect(res.status, `${who} ${r.method} ${r.path}`).toBe(status)
      }
      expect(await count()).toBe(before)
    })
  }

  it('an API token and an agent are told it needs a signed-in person', async () => {
    for (const token of [humanToken(OWNER, { access: ['read', 'write'] }), agent('ag-owner', OWNER, { access: ['read', 'write'] })]) {
      const res = await call('POST', '/api/orgs/acme/agents/ag-software/suspend', token, {})
      expect(await json(res.res)).toMatchObject({ error: 'session_required' })
    }
  })

  it('an owner and an admin who signed in may', async () => {
    for (const who of [OWNER, 'u-admin']) {
      for (const r of routes()) expect((await call(r.method, r.path, session(who), r.body)).status, `${who} ${r.method} ${r.path}`).toBe(200)
    }
  })

  it('a bad policy is a 400 and stores nothing', async () => {
    const before = await count()
    expect((await call('PUT', '/api/orgs/acme/agent-policy', session(OWNER), { agent_policy: 'everyone' })).status).toBe(400)
    expect((await call('PUT', '/api/orgs/acme/agent-policy', session(OWNER), {})).status).toBe(400)
    expect(await count()).toBe(before)
  })

  it('the policy is stored as an event with the person who chose it; the same choice again writes nothing', async () => {
    const { id } = await call('PUT', '/api/orgs/acme/agent-policy', session('u-admin'), { agent_policy: 'member' })
    const [ev] = await ofType('AgentPolicySet')
    expect(ev!.streamId).toBe(orgId)
    expect(ev!.actor).toBe('user:u-admin')
    expect(ev!.payload).toEqual({ agent_policy: 'member', at: expect.any(Number) })
    expect(ev!.metadata?.audit).toEqual({ kind: 'human', actor: 'user:u-admin', actor_id: 'u-admin', via: 'session', client: 'api', request_id: id, org_id: orgId })
    const n = await count()
    await call('PUT', '/api/orgs/acme/agent-policy', session('u-admin'), { agent_policy: 'member' })
    expect(await count()).toBe(n)
  })

  it('reading the Agents list is for an owner or admin; a member, a viewer and a stranger are refused', async () => {
    for (const who of ['u-member', 'u-viewer', 'u-stranger']) expect((await call('GET', '/api/orgs/acme/agents', session(who))).status).toBe(403)
    const list = await json<{ agent_policy: string; agents: Array<Record<string, unknown>> }>((await call('GET', '/api/orgs/acme/agents', session('u-admin'))).res)
    expect(list.agents).toHaveLength(1)
    expect(list.agents[0]).toMatchObject({ agent_id: 'ag-software', actor: 'agent:ag-software@u-member', owner_id: 'u-member', state: 'seen', member_allowed: false })
    expect(list.agents[0]!['first_seen_at']).toEqual(expect.any(Number))
    expect(list.agents[0]!['last_seen_at']).toBeGreaterThanOrEqual(list.agents[0]!['first_seen_at'] as number)
  })

  it('the list says what the agent is now: pending once the policy would not let it in', async () => {
    await policy('agent')
    const list = await json<{ agents: Array<{ state: string }> }>((await call('GET', '/api/orgs/acme/agents', session(OWNER))).res)
    expect(list.agents[0]!.state).toBe('pending')
    await call('POST', '/api/orgs/acme/agents/ag-software/approve', session(OWNER))
    expect((await json<{ agents: Array<{ state: string }> }>((await call('GET', '/api/orgs/acme/agents', session(OWNER))).res)).agents[0]!.state).toBe('approved')
  })
})

describe('the Agents tab', () => {
  const browse = (token: string) => {
    const send = (method: string, path: string, form?: Record<string, string>) => app.app.fetch(new Request(`http://localhost${path}`, {
      method,
      headers: { cookie: `oidc_token=${token}`, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    }))
    return { get: (p: string) => send('GET', p), post: (p: string, f: Record<string, string> = {}) => send('POST', p, f) }
  }

  it('lists who, whose, when and the state, with approve and suspend, for an owner or admin only', async () => {
    await policy('agent')
    await perms(SOFTWARE)
    const html = await (await browse(session(OWNER)).get('/ui/acme/agents')).text()
    expect(html).toContain('ag-software@u-member')
    expect(html).toContain('Waiting for approval')
    expect(html).toContain('/agents/ag-software/approve')
    expect(html).toContain('/agents/ag-software/suspend')
    expect(html).toMatch(/first seen \d{4}-\d\d-\d\d/)
    expect((await browse(session('u-member')).get('/ui/acme/agents')).status).toBe(403)
  })

  it('every tab links to it for those who manage, and not for a member', async () => {
    expect(await (await browse(session('u-admin')).get('/ui/acme/members')).text()).toContain('/org/acme/agents')
    expect(await (await browse(session('u-member')).get('/ui/acme/members')).text()).not.toContain('/org/acme/agents')
  })

  it('the forms go through the API: approve, suspend, the policy, and a member\'s allowance', async () => {
    await perms(SOFTWARE)
    const b = browse(session(OWNER))
    expect((await b.post('/ui/acme/agents/policy', { agent_policy: 'member' })).headers.get('location')).toContain('ok=policy')
    expect((await b.post('/ui/acme/agents/policy', { agent_policy: 'bogus' })).headers.get('location')).toContain('err=policy')
    expect((await b.post('/ui/acme/agents/members/u-member/allow')).headers.get('location')).toContain('ok=allowed')
    expect((await perms(SOFTWARE)).role).toBe('member')
    expect(await (await b.get('/ui/acme/agents')).text()).toContain('/agents/members/u-member/disallow')
    expect((await b.post('/ui/acme/agents/ag-software/suspend')).headers.get('location')).toContain('ok=suspended')
    expect((await perms(SOFTWARE)).reason).toBe('agent_suspended')
    expect((await b.post('/ui/acme/agents/ag-software/approve')).headers.get('location')).toContain('ok=approved')
    expect((await perms(SOFTWARE)).role).toBe('member')
  })

  it('a member who posts the forms is refused by the API and nothing is stored', async () => {
    await perms(SOFTWARE)
    const before = await count()
    const b = browse(session('u-member'))
    for (const path of ['/ui/acme/agents/policy', '/ui/acme/agents/ag-software/suspend', '/ui/acme/agents/members/u-member/allow']) {
      expect((await b.post(path, { agent_policy: 'agent' })).headers.get('location')).toContain('err=forbidden')
    }
    expect(await count()).toBe(before)
  })
})

// ── R7: resolving people ──────────────────────────────────────────────────────

/** A stand-in for iam's `/users/resolve`, answering only to a realm token (never to a `bwt_`). */
let iam: Server
let seenBearers: string[]
const PEOPLE: Record<string, { email: string; name: string }> = {
  [OWNER]: { email: 'olga@acme.test', name: 'Olga Owner' },
  'u-admin': { email: 'adnan@acme.test', name: 'Adnan Admin' },
  'u-member': { email: 'mert@acme.test', name: 'Mert Member' },
  'u-member2': { email: 'mert.two@acme.test', name: 'mert member' },
  'u-viewer': { email: 'vera@acme.test', name: 'Vera Viewer' },
  'u-stranger': { email: 'sam@elsewhere.test', name: 'Sam Stranger' },
}

describe('resolving people in an organization', () => {
  beforeAll(async () => {
    iam = createServer((req, res) => {
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => {
        res.setHeader('content-type', 'application/json')
        // org's own service token, and the agents of the members (none here; directory.test.ts has some)
        if (req.url?.endsWith('/service-token')) return void res.end(JSON.stringify({ token: 'svc', expires_in: 3600 }))
        if (req.url?.endsWith('/_/agents/of-users')) return void res.end(JSON.stringify({ agents: [], handles: {} }))
        seenBearers.push(String(req.headers.authorization))
        const ids: string[] = JSON.parse(body).ids
        res.end(JSON.stringify({ users: ids.filter((id) => PEOPLE[id]).map((id) => ({ id, ...PEOPLE[id] })) }))
      })
    })
    await new Promise<void>((r) => iam.listen(0, r))
  })
  afterAll(() => { iam.close() })
  beforeEach(() => {
    seenBearers = []
    resetIdentityCache()
    const url = `http://127.0.0.1:${(iam.address() as { port: number }).port}`
    process.env['IAM_SERVICE_URL'] = url
    process.env['AUTH_URL'] = url
    process.env['ORG_AUTH_CLIENT_SECRET'] = 'test-secret'
  })

  const resolve = (token: string, refs: unknown, path = '/api/orgs/acme/members/resolve') => call('POST', path, token, { refs })
  type R = { results: Array<{ ref: string; result: string; member?: { user_id: string; role: string; email?: string; name?: string }; candidates?: Array<{ user_id: string }> }> }

  it('answers member, ambiguous and none, in the order asked, for an exact email or a name without regard to case', async () => {
    const r = await resolve(session('u-member'), ['MERT@acme.test', 'vera viewer', 'mert member', 'Nobody Here', 'sam@elsewhere.test', 'mert'])
    expect(r.status).toBe(200)
    const { results } = await json<R>(r.res)
    expect(results.map((x) => [x.ref, x.result])).toEqual([
      ['MERT@acme.test', 'member'], ['vera viewer', 'member'], ['mert member', 'ambiguous'],
      ['Nobody Here', 'none'], ['sam@elsewhere.test', 'none'], ['mert', 'none'],
    ])
    expect(results[0]!.member).toEqual({ user_id: 'u-member', role: 'member', email: 'mert@acme.test', name: 'Mert Member' })
    expect(results[1]!.member).toMatchObject({ user_id: 'u-viewer', role: 'viewer' })
    expect(results[2]!.candidates!.map((c) => c.user_id).sort()).toEqual(['u-member', 'u-member2'])
  })

  it('only this organization\'s members: someone elsewhere in the realm is none, never found', async () => {
    const { results } = await json<R>((await resolve(session(OWNER), ['sam@elsewhere.test', 'Sam Stranger'])).res)
    expect(results.map((x) => x.result)).toEqual(['none', 'none'])
  })

  it('every member may ask, a viewer too; so may a member\'s agent that can read', async () => {
    for (const token of [session('u-viewer'), agent('ag-1', 'u-member', { access: ['read'] }), humanToken('u-member', { access: ['read'] }), agent('ag-2', 'u-member')]) {
      const r = await resolve(token, ['vera@acme.test'])
      expect(r.status).toBe(200)
      expect((await json<R>(r.res)).results[0]).toMatchObject({ result: 'member' })
    }
  })

  it('is refused, storing nothing, to a stranger (404), a machine, a service, an agent that cannot read, one bound elsewhere, and an agent with nobody behind it', async () => {
    const other = (await json<{ org: { id: string } }>(await app.post('/api/orgs', { name: 'Globex', slug: 'globex' }, session('u-globex')))).org.id
    const before = await count()
    const cases: Array<[string, string, number]> = [
      ['a stranger', session('u-stranger'), 404],
      ['a machine', machine('k1', { org: orgId, role: 'admin' }), 403],
      ['a service', service('quillpath'), 403],
      ['an agent that may not read', agent('ag-3', 'u-member', { access: [] }), 403],
      ['an agent with write only', agent('ag-4', 'u-member', { access: ['write'] }), 403],
      ['an agent with nobody behind it', agent('a0', undefined), 403],
      ['an agent bound to another organization', agent('ag-5', 'u-member', { org: other }), 404],
    ]
    for (const [who, token, status] of cases) expect((await resolve(token, ['mert@acme.test'])).status, who).toBe(status)
    expect(seenBearers).toEqual([])
    expect(await count()).toBe(before)
  })

  it('at most 50 refs: 51 is a 400, 50 is fine, and a ref that is not text is a 400', async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `person-${i}`)
    expect((await resolve(session(OWNER), fifty)).status).toBe(200)
    expect((await resolve(session(OWNER), [...fifty, 'one more'])).status).toBe(400)
    expect((await resolve(session(OWNER), [1, 2])).status).toBe(400)
    expect((await resolve(session(OWNER), 'mert')).status).toBe(400)
  })

  it('asking changes nothing: a read, so it is no write for the principal matrix and stores nothing', async () => {
    const before = await count()
    await resolve(session('u-member'), ['mert@acme.test'])
    await resolve(agent('ag-1', 'u-member', { access: ['read'] }), ['mert@acme.test'])
    // (the agent was noted by the PDP only, not by this read)
    expect(await ofType('AgentSeen')).toHaveLength(0)
    expect(await count()).toBe(before)
  })

  it('the literal route names its organization in the body, in X-Org-Id, or by the credential\'s binding', async () => {
    const asked = (token: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => app.app.fetch(new Request('http://localhost/api/members/resolve', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    }))
    expect((await json<R>(await asked(session('u-member'), { refs: ['vera@acme.test'], org_id: orgId }))).results[0]!.result).toBe('member')
    expect((await json<R>(await asked(session('u-member'), { refs: ['vera@acme.test'] }, { 'X-Org-Id': 'acme' }))).results[0]!.result).toBe('member')
    expect((await json<R>(await asked(agent('ag-6', 'u-member', { org: orgId }), { refs: ['vera@acme.test'] }))).results[0]!.result).toBe('member')
    expect((await asked(session('u-member'), { refs: ['x'] })).status).toBe(400)
    expect((await asked(session('u-stranger'), { refs: ['x'], org_id: orgId })).status).toBe(404)
    const other = (await json<{ org: { id: string } }>(await app.post('/api/orgs', { name: 'Globex', slug: 'globex' }, session('u-globex')))).org.id
    expect((await asked(agent('ag-7', 'u-member', { org: orgId }), { refs: ['x'], org_id: other })).status).toBe(404)
  })

  it('without names from iam it says so (503) instead of answering none for everybody', async () => {
    delete process.env['IAM_SERVICE_URL']
    const r = await resolve(session(OWNER), ['mert@acme.test'])
    expect(r.status).toBe(503)
    expect(await json(r.res)).toMatchObject({ error: 'identity_unavailable' })
  })
})

// ── the member list under an API token ────────────────────────────────────────

describe('the member list under a bwt_ token', () => {
  let authz: Server
  let minted: Record<string, unknown> = {}
  beforeAll(async () => {
    authz = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ token: signHs256Jwt(minted as never, JWT_SECRET, 300), token_type: 'bearer', expires_in: 300 }))
    })
    await new Promise<void>((r) => authz.listen(0, r))
    iam = createServer((req, res) => {
      seenBearers.push(String(req.headers.authorization))
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => {
        const ids: string[] = JSON.parse(body).ids
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ users: ids.filter((id) => PEOPLE[id]).map((id) => ({ id, ...PEOPLE[id] })) }))
      })
    })
    await new Promise<void>((r) => iam.listen(0, r))
  })
  afterAll(() => { authz.close(); iam.close() })
  beforeEach(() => {
    seenBearers = []
    resetIdentityCache()
    resetAuthExchange()
    process.env['AUTH_URL'] = `http://127.0.0.1:${(authz.address() as { port: number }).port}`
    process.env['IAM_SERVICE_URL'] = `http://127.0.0.1:${(iam.address() as { port: number }).port}`
  })

  /** What auth-service puts in the realm token it exchanges an API token for (`/exchange-key`). */
  const exchanged = {
    agent: { sub: 'ag-software', type: 'assistant', kind: 'agent', via: 'token', actor: 'agent:software@u-member', credential_id: 'tok_9', on_behalf_of: 'user:u-member', access: ['read'] },
    human: { sub: 'u-member', type: 'assistant', kind: 'human', via: 'token', actor: 'user:u-member', credential_id: 'tok_9', access: ['read'] },
    bound: { sub: 'ag-software', type: 'assistant', kind: 'agent', via: 'token', actor: 'agent:software@u-member', credential_id: 'tok_9', on_behalf_of: 'user:u-member', access: ['read'], org_id: 'acme' },
  }

  for (const [name, claims] of Object.entries(exchanged)) {
    it(`${name}: lists every member of the organization, with their names, asking iam with the realm token and never the bwt_`, async () => {
      minted = claims
      const res = await app.get('/api/orgs/acme/members', 'bwt_secretsecretsecret')
      expect(res.status).toBe(200)
      const { members } = await json<{ members: Array<{ user_id: string; role: string; email?: string; name?: string }> }>(res)
      expect(members.map((m) => m.user_id).sort()).toEqual(['u-admin', 'u-member', 'u-member2', 'u-viewer', OWNER].sort())
      for (const m of members) expect(m, m.user_id).toMatchObject({ email: PEOPLE[m.user_id]!.email, name: PEOPLE[m.user_id]!.name })
      expect(seenBearers).toHaveLength(1)
      expect(seenBearers[0]).toMatch(/^Bearer eyJ/)
      expect(seenBearers.join(' ')).not.toContain('bwt_')
    })
  }

  it('a token that is nobody\'s (a machine) is refused, not given an empty list', async () => {
    minted = { sub: 'key-1', type: 'assistant', kind: 'machine', via: 'key', actor: 'machine:key-1@acme', credential_id: 'key-1', role: 'admin', org_id: orgId }
    expect((await app.get('/api/orgs/acme/members', 'bwt_secretsecretsecret')).status).toBe(403)
  })

  it('and it resolves a person by name under the same token', async () => {
    minted = exchanged.agent
    const r = await json<R2>(await app.post('/api/orgs/acme/members/resolve', { refs: ['Vera Viewer'] }, 'bwt_secretsecretsecret'))
    expect(r.results[0]).toMatchObject({ result: 'member', member: { user_id: 'u-viewer' } })
  })
  type R2 = { results: Array<{ result: string; member?: { user_id: string } }> }
})

describe('the client', () => {
  const viaApp = ((url: string | URL | Request, init?: RequestInit) => app.app.fetch(new Request(url, init))) as typeof fetch
  const as = (token: string) => createOrgClient({ base_url: 'http://org.test/api', token, fetch: viaApp })

  it('lists, sets the policy, approves, suspends and allows, as the same routes do', async () => {
    await perms(SOFTWARE)
    const owner = as(session(OWNER))
    expect(await owner.setAgentPolicy('acme', 'agent')).toBe('agent')
    const list = await owner.listAgents('acme')
    expect(list).toMatchObject({ agent_policy: 'agent', allowed_members: [] })
    expect(list.agents[0]).toMatchObject({ agent_id: 'ag-software', state: 'pending' })
    await owner.approveAgent('acme', 'ag-software')
    expect((await perms(SOFTWARE)).role).toBe('member')
    await owner.suspendAgent('acme', 'ag-software')
    expect((await perms(SOFTWARE)).reason).toBe('agent_suspended')
    await owner.allowMemberAgents('acme', 'u-member')
    expect((await owner.listAgents('acme')).allowed_members).toEqual(['u-member'])
    await owner.allowMemberAgents('acme', 'u-member', false)
    expect((await owner.listAgents('acme')).allowed_members).toEqual([])
  })

  it('PermissionSet and EffectiveRole carry the reason', async () => {
    await policy('agent')
    const agentClient = as(SOFTWARE)
    expect(await agentClient.permissions({ app: 'quillpath', scope_id: orgId })).toMatchObject({ role: 'none', reason: 'agent_pending_approval' })
    expect(await agentClient.effectiveRole(orgId)).toEqual({ role: 'none', reason: 'agent_pending_approval' })
    expect(await agentClient.check({ app: 'quillpath', action: 'deal.read', scope_id: orgId })).toMatchObject({ allowed: false, reason: 'agent_pending_approval' })
  })
})

describe('requireOrg tells a product why an agent was refused', () => {
  const viaApp = ((url: string | URL | Request, init?: RequestInit) => app.app.fetch(new Request(url, init))) as typeof fetch
  const get = (token: string, org = 'acme') => {
    const a = new Hono()
    a.use('*', requireAuth)
    a.use('*', requireOrg({ base_url: 'http://org.test/api', fetch: viaApp }))
    a.get('/x', (c) => c.json({ role: c.get('org_role') }))
    return a.fetch(new Request('http://svc/x', { headers: { Authorization: `Bearer ${token}`, 'X-Org-Id': org } }))
  }

  it('pending and suspended answer 403 with the reason as the error and a sentence saying who can lift it', async () => {
    await policy('agent')
    const pending = await get(SOFTWARE)
    expect(pending.status).toBe(403)
    expect(await json(pending)).toEqual({ error: 'agent_pending_approval', message: expect.stringMatching(/owner or admin can approve/) })
    await call('POST', '/api/orgs/acme/agents/ag-software/approve', session(OWNER))
    expect(await json(await get(SOFTWARE))).toEqual({ role: 'member' })
    await call('POST', '/api/orgs/acme/agents/ag-software/suspend', session(OWNER))
    const suspended = await get(SOFTWARE)
    expect(suspended.status).toBe(403)
    expect(await json(suspended)).toEqual({ error: 'agent_suspended', message: expect.stringMatching(/owner or admin can allow it again/) })
  })

  it('every other refusal is what it was: a stranger, a person, an agent of a stranger', async () => {
    const same = { error: 'forbidden', message: 'Not a member of this org' }
    expect(await json(await get(session('u-stranger')))).toEqual(same)
    expect(await json(await get(agent('ag-x', 'u-stranger')))).toEqual(same)
    expect(await json(await get(agent('a0', undefined)))).toEqual(same)
  })
})
