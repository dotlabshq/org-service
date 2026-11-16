/**
 * The organization's directory of people and agents, and resolving agent names
 * (0.17.1). iam owns who an agent is and whose; this organization adds its
 * standing. iam's `POST /_/agents/of-users` is stood in for here, answering
 * only about the people it is asked about, as the real one does.
 *
 *  · members, and a member's agents that may read, see the directory; nobody
 *    else does; nothing a read does is stored;
 *  · only this organization's members and their agents are ever shown or
 *    resolved: never another organization's, never a stranger's;
 *  · an agent resolves under its owner's handle, or by a bare name when one
 *    member has it; a member's valid name that does not exist yet is `unborn`.
 */
import { createServer, type Server } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bootTestFoldBase, makeTestApp, type TestFoldBase } from './setup.js'
import { agent, humanToken, json, machine, service, session, type App } from './kit.js'
import { resetIdentityCache } from '../lib/identity.js'

let fb: TestFoldBase
let app: App
let iam: Server
let orgId: string
let iamDown = false
let reqN = 0
const saved = { ...process.env }
const OWNER = 'u-owner'

const PEOPLE: Record<string, { email: string; name: string }> = {
  [OWNER]: { email: 'olga@acme.test', name: 'Olga Owner' },
  'u-admin': { email: 'adnan@acme.test', name: 'Adnan Admin' },
  'u-member': { email: 'mert@acme.test', name: 'Mert Member' },
  'u-member2': { email: 'meryem@acme.test', name: 'Meryem Member' },
  'u-viewer': { email: 'vera@acme.test', name: 'Vera Viewer' },
  'u-stranger': { email: 'sam@elsewhere.test', name: 'Sam Stranger' },
  'u-globex': { email: 'gus@globex.test', name: 'Gus Globex' },
}
const HANDLES: Record<string, string> = { [OWNER]: 'olga', 'u-admin': 'adnan', 'u-member': 'mert', 'u-member2': 'meryem', 'u-viewer': 'vera', 'u-stranger': 'sam', 'u-globex': 'gus' }
const iamAgent = (id: string, name: string, owner: string, kind: 'role' | 'client' = 'role', state = 'active') => ({
  id, name, actor: `agent:${name}@${HANDLES[owner]}`, owner_id: owner, owner_handle: HANDLES[owner], state, kind, created_at: 1, last_used_at: null,
})
const REMOVED = [{ owner_id: 'u-member', name: 'old' }, { owner_id: 'u-stranger', name: 'gone' }, { owner_id: 'u-globex', name: 'gusold' }]
const AGENTS = [
  iamAgent('ag-software', 'software', 'u-member'),
  iamAgent('ag-platform', 'platform', 'u-member'),
  iamAgent('ag-platform2', 'platform', 'u-member2'),
  iamAgent('ag-claude', 'claude-code', 'u-member', 'client'),
  iamAgent('ag-susp', 'parked', 'u-member', 'role', 'suspended'),
  iamAgent('ag-sam', 'software', 'u-stranger'),
  iamAgent('ag-gus', 'gusbot', 'u-globex'),
]

beforeAll(async () => {
  fb = await bootTestFoldBase()
  iam = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (req.url?.endsWith('/service-token')) return void res.end(JSON.stringify({ token: 'svc', expires_in: 3600 }))
      if (iamDown) { res.statusCode = 503; return void res.end('{}') }
      if (req.url?.endsWith('/_/agents/of-users')) {
        // as iam 0.12.1: only a service token, `user_ids` strings; removed agents are not listed
        if (req.headers.authorization !== 'Bearer svc') { res.statusCode = 403; return void res.end('{"error":"forbidden"}') }
        const ids: string[] = JSON.parse(body).user_ids
        if (!Array.isArray(ids) || ids.some((i) => typeof i !== 'string')) { res.statusCode = 400; return void res.end('{"error":"bad_request"}') }
        return void res.end(JSON.stringify({
          agents: AGENTS.filter((a) => ids.includes(a.owner_id)),
          removed: REMOVED.filter((r) => ids.includes(r.owner_id)),
          handles: Object.fromEntries(ids.filter((id) => HANDLES[id]).map((id) => [id, HANDLES[id]])),
        }))
      }
      const ids: string[] = JSON.parse(body).ids
      res.end(JSON.stringify({ users: ids.filter((id) => PEOPLE[id]).map((id) => ({ id, ...PEOPLE[id] })) }))
    })
  })
  await new Promise<void>((r) => iam.listen(0, r))
}, 30_000)
afterAll(async () => { iam.close(); await fb.stop() })
beforeEach(async () => {
  iamDown = false
  resetIdentityCache()
  const url = `http://127.0.0.1:${(iam.address() as { port: number }).port}`
  process.env['IAM_SERVICE_URL'] = url
  process.env['AUTH_URL'] = url
  process.env['ORG_AUTH_CLIENT_SECRET'] = 'test-secret'
  app = await makeTestApp(fb)
  orgId = (await json<{ org: { id: string } }>(await app.post('/api/orgs', { name: 'Acme', slug: 'acme' }, session(OWNER)))).org.id
  for (const [user, role] of [['u-admin', 'admin'], ['u-member', 'member'], ['u-member2', 'member'], ['u-viewer', 'viewer']] as const) {
    await app.post('/api/orgs/acme/members', { user_id: user, role }, session(OWNER))
  }
  await app.post('/api/orgs', { name: 'Globex', slug: 'globex' }, session('u-globex'))
  expect((await app.post('/_/apps/register', { name: 'qp', origin: 'https://qp.test', actions: { 'deal.read': { min_role: 'viewer', access: 'read' } } }, service('qp'))).status).toBe(201)
})
afterEach(() => { process.env = { ...saved } })

const count = async () => (await app.raw().readAll({ limit: 100_000 })).length
async function call(method: string, path: string, token: string, body?: unknown) {
  const id = `req-dir-${String(++reqN).padStart(4, '0')}`
  const res = await app.app.fetch(new Request(`http://localhost${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Request-Id': id },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  return { res, status: res.status }
}
const SOFTWARE = agent('ag-software', 'u-member')
const perms = async (token: string) => json<{ role: string; reason?: string }>(await app.post('/api/authz/permissions', { app: 'qp', scope_id: orgId }, token))
type Dir = { members: Array<Record<string, unknown>>; agents: Array<Record<string, unknown>> }
const directory = async (token: string) => json<Dir>((await call('GET', '/api/orgs/acme/directory', token)).res)
const resolve = async (token: string, refs: string[]) => (await json<{ results: Array<Record<string, any>> }>((await call('POST', '/api/orgs/acme/members/resolve', token, { refs })).res)).results

describe('the directory', () => {
  it('lists the members with role, email, name and handle, and their agents with kind and standing none until seen', async () => {
    const d = await directory(session('u-viewer'))
    expect(d.members.map((m) => m['user_id']).sort()).toEqual([OWNER, 'u-admin', 'u-member', 'u-member2', 'u-viewer'].sort())
    expect(d.members.find((m) => m['user_id'] === 'u-member')).toEqual({ user_id: 'u-member', role: 'member', email: 'mert@acme.test', name: 'Mert Member', handle: 'mert' })
    expect(d.agents.map((a) => a['agent_id']).sort()).toEqual(['ag-claude', 'ag-platform', 'ag-platform2', 'ag-software', 'ag-susp'])
    expect(d.agents.find((a) => a['agent_id'] === 'ag-software')).toEqual({ agent_id: 'ag-software', name: 'software', actor: 'agent:software@mert', owner_id: 'u-member', kind: 'role', standing: 'none' })
    expect(d.agents.find((a) => a['agent_id'] === 'ag-claude')).toMatchObject({ kind: 'client', standing: 'none' })
  })

  it('never another organization\'s people or agents, nor a stranger\'s', async () => {
    const d = await directory(session('u-member'))
    expect(JSON.stringify(d)).not.toMatch(/u-globex|gus|ag-sam|u-stranger|sam@|ag-old/)
  })

  it('shows what the organization has decided: seen, pending, approved, suspended', async () => {
    const standingOf = async (id: string) => (await directory(session('u-member'))).agents.find((a) => a['agent_id'] === id)!['standing']
    await perms(SOFTWARE)
    expect(await standingOf('ag-software')).toBe('seen')
    await call('PUT', '/api/orgs/acme/agent-policy', session(OWNER), { agent_policy: 'agent' })
    expect(await standingOf('ag-software')).toBe('pending')
    await call('POST', '/api/orgs/acme/agents/ag-software/approve', session(OWNER))
    expect(await standingOf('ag-software')).toBe('approved')
    await call('POST', '/api/orgs/acme/agents/ag-software/suspend', session(OWNER))
    expect(await standingOf('ag-software')).toBe('suspended')
    expect(await standingOf('ag-platform')).toBe('none')
  })

  it('is read by every member, and by a member\'s agent or API token that may read', async () => {
    for (const token of [session(OWNER), session('u-admin'), session('u-member'), session('u-viewer'), agent('ag-platform', 'u-member', { access: ['read'] }), humanToken('u-member', { access: ['read'] })]) {
      expect((await call('GET', '/api/orgs/acme/directory', token)).status).toBe(200)
    }
  })

  it('is refused, storing nothing, to a stranger (404), a machine, a service, an agent that cannot read, one with nobody behind it, one bound elsewhere, and a suspended agent', async () => {
    await perms(SOFTWARE)
    await call('POST', '/api/orgs/acme/agents/ag-software/suspend', session(OWNER))
    const before = await count()
    const cases: Array<[string, string, number]> = [
      ['stranger', session('u-stranger'), 404],
      ['machine', machine('k1', { org: orgId, role: 'admin' }), 403],
      ['service', service('qp'), 403],
      ['agent without read', agent('ag-9', 'u-member', { access: [] }), 403],
      ['agent with nobody behind it', agent('a0', undefined), 403],
      ['agent bound to another org', agent('ag-8', 'u-member', { org: 'globex' }), 404],
      ['suspended agent', SOFTWARE, 403],
    ]
    for (const [who, token, status] of cases) expect((await call('GET', '/api/orgs/acme/directory', token)).status, who).toBe(status)
    expect(await count()).toBe(before)
  })

  it('a read writes nothing, not even the first sight of an agent', async () => {
    const before = await count()
    await directory(agent('ag-platform', 'u-member', { access: ['read'] }))
    await directory(session('u-member'))
    expect(await count()).toBe(before)
  })

  it('says 503 when iam cannot say, not an empty directory', async () => {
    iamDown = true
    const r = await call('GET', '/api/orgs/acme/directory', session('u-member'))
    expect(r.status).toBe(503)
    expect(await json(r.res)).toMatchObject({ error: 'identity_unavailable' })
  })

  it('the client reads it', async () => {
    const { createOrgClient } = await import('../../clients/ts/src/client.js')
    const c = createOrgClient({ base_url: 'http://org.test/api', token: session('u-member'), fetch: ((u: string, i?: RequestInit) => app.app.fetch(new Request(u, i))) as typeof fetch })
    expect((await c.directory('acme')).members).toHaveLength(5)
  })
})

describe('resolving agents', () => {
  it('a suspended agent in iam is listed and resolves (its standing here is separate); a removed name is none with agent_removed, never unborn', async () => {
    const r = await resolve(session('u-viewer'), ['parked@mert', 'old@mert', 'agent:OLD@Mert', 'old', 'gone@sam', 'gusold@gus'])
    expect(r[0]).toMatchObject({ result: 'agent', agent: { agent_id: 'ag-susp', standing: 'none' } })
    expect(r[1]).toEqual({ ref: 'old@mert', result: 'none', reason: 'agent_removed' })
    expect(r[2]).toEqual({ ref: 'agent:OLD@Mert', result: 'none', reason: 'agent_removed' })
    // a bare name ignores removed names; a stranger's or another organization's removed name says nothing
    expect(r[3]).toEqual({ ref: 'old', result: 'none' })
    expect(r.slice(4)).toEqual([{ ref: 'gone@sam', result: 'none' }, { ref: 'gusold@gus', result: 'none' }])
  })

  const asMember = session('u-viewer')

  it('name@handle and agent:name@handle name one agent of that member', async () => {
    const r = await resolve(asMember, ['software@mert', 'agent:software@mert', 'SOFTWARE@Mert', 'claude-code@mert'])
    expect(r.map((x) => x['result'])).toEqual(['agent', 'agent', 'agent', 'agent'])
    expect(r[0]!['agent']).toEqual({ agent_id: 'ag-software', name: 'software', actor: 'agent:software@mert', owner_id: 'u-member', kind: 'role', standing: 'none' })
    expect(r[3]!['agent']).toMatchObject({ kind: 'client' })
  })

  it('carries the standing here, a suspended agent included', async () => {
    await perms(SOFTWARE)
    await call('POST', '/api/orgs/acme/agents/ag-software/suspend', session(OWNER))
    expect((await resolve(asMember, ['software@mert']))[0]!['agent']).toMatchObject({ standing: 'suspended' })
  })

  it('a bare name resolves when exactly one member has such an agent, and is ambiguous when several do', async () => {
    const r = await resolve(asMember, ['software', 'platform', 'nothing'])
    expect(r[0]).toMatchObject({ result: 'agent', agent: { agent_id: 'ag-software' } })
    expect(r[1]!['result']).toBe('ambiguous')
    expect(r[1]!['candidates'].map((c: { agent_id: string }) => c.agent_id).sort()).toEqual(['ag-platform', 'ag-platform2'])
    expect(r[2]).toEqual({ ref: 'nothing', result: 'none' })
  })

  it('a member\'s valid name that does not exist yet is unborn, with the owner and the actor it will have', async () => {
    const r = await resolve(asMember, ['reviewer@mert', 'agent:reviewer@meryem'])
    expect(r[0]).toEqual({ ref: 'reviewer@mert', result: 'unborn', unborn: { name: 'reviewer', owner_id: 'u-member', actor: 'agent:reviewer@mert' } })
    expect(r[1]).toMatchObject({ result: 'unborn', unborn: { owner_id: 'u-member2', actor: 'agent:reviewer@meryem' } })
  })

  it('is none for a handle that is not this organization\'s member, a name that could never be an agent, and agent: with no handle', async () => {
    const r = await resolve(asMember, ['software@sam', 'reviewer@gus', 'Bad Name@mert', '1abc@mert', 'agent:software', 'software@nobody'])
    expect(r.map((x) => x['result'])).toEqual(['none', 'none', 'none', 'none', 'none', 'none'])
  })

  it('another person\'s agent resolves only under that person\'s handle: platform@mert is not meryem\'s', async () => {
    const r = await resolve(asMember, ['platform@mert', 'platform@meryem'])
    expect(r[0]!['agent']).toMatchObject({ agent_id: 'ag-platform', owner_id: 'u-member' })
    expect(r[1]!['agent']).toMatchObject({ agent_id: 'ag-platform2', owner_id: 'u-member2' })
  })

  it('never another organization\'s agent or a stranger\'s', async () => {
    const r = await resolve(asMember, ['gusbot@gus', 'gusbot', 'software@sam'])
    expect(r.map((x) => x['result'])).toEqual(['none', 'none', 'none'])
  })

  it('members still resolve as before, an email even though it looks like name@handle, and mixed refs keep their order', async () => {
    const r = await resolve(asMember, ['mert@acme.test', 'software@mert', 'Vera Viewer', 'ghost'])
    expect(r.map((x) => x['result'])).toEqual(['member', 'agent', 'member', 'none'])
  })

  it('who may ask is as before, and a read stores nothing', async () => {
    const before = await count()
    expect((await call('POST', '/api/orgs/acme/members/resolve', agent('ag-platform', 'u-member', { access: ['read'] }), { refs: ['software@mert'] })).status).toBe(200)
    for (const [token, status] of [[session('u-stranger'), 404], [machine('k1', { org: orgId, role: 'admin' }), 403], [service('qp'), 403], [agent('ag-9', 'u-member', { access: [] }), 403]] as const) {
      expect((await call('POST', '/api/orgs/acme/members/resolve', token, { refs: ['software@mert'] })).status).toBe(status)
    }
    expect(await count()).toBe(before)
  })

  it('says 503 when iam cannot list agents, instead of none', async () => {
    iamDown = true
    expect((await call('POST', '/api/orgs/acme/members/resolve', asMember, { refs: ['software@mert'] })).status).toBe(503)
  })
})
