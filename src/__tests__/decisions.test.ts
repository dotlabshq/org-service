/**
 * The PDP reads who is acting from the token (org-service 0.13, workspace ADR
 * 0004 step 3): every principal × every kind of policy × every role, for
 * `/authz/role`, `/authz/check` and `/authz/permissions`, against a model of
 * the rules written out separately so a change in either shows up.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootTestFoldBase, makeTestApp, type TestFoldBase } from './setup.js'
import { agent, humanToken, json, legacyAssistant, machine, makeWorld, service, session, type Access, type App, type World } from './kit.js'

let fb: TestFoldBase
let app: App
let w: World

const APP_SVC = service('quillpath')
const MANIFEST = {
  name: 'quillpath',
  origin: 'https://quillpath.example',
  actions: {
    'read.viewer': { min_role: 'viewer', access: 'read' },
    'write.member': { min_role: 'member', access: 'write' },
    'write.admin': { min_role: 'admin', access: 'write' },
    'write.owner': { min_role: 'owner' },
    'session.member': { min_role: 'member', requires: 'session' },
    'person.member': { min_role: 'member', requires: 'person' },
    'service.owner': { min_role: 'owner', services: ['svc-a'] },
    'noagent.member': { min_role: 'member', deny_kinds: ['agent'] },
    'nomachine.viewer': { min_role: 'viewer', access: 'read', deny_kinds: ['machine'] },
    'nokind.viewer': { min_role: 'viewer', access: 'read', deny_kinds: ['agent', 'machine'] },
    'session.noagent': { min_role: 'viewer', requires: 'session', deny_kinds: ['agent'] },
  },
} as const
type Pol = { min: string; access: 'read' | 'write'; requires?: 'person' | 'session'; services?: string[]; deny?: Array<'agent' | 'machine'> }
const POLICIES: Record<string, Pol> = {
  'read.viewer': { min: 'viewer', access: 'read' },
  'write.member': { min: 'member', access: 'write' },
  'write.admin': { min: 'admin', access: 'write' },
  'write.owner': { min: 'owner', access: 'write' },
  'session.member': { min: 'member', access: 'write', requires: 'session' },
  'person.member': { min: 'member', access: 'write', requires: 'person' },
  'service.owner': { min: 'owner', access: 'write', services: ['svc-a'] },
  'noagent.member': { min: 'member', access: 'write', deny: ['agent'] },
  'nomachine.viewer': { min: 'viewer', access: 'read', deny: ['machine'] },
  'nokind.viewer': { min: 'viewer', access: 'read', deny: ['agent', 'machine'] },
  'session.noagent': { min: 'viewer', access: 'write', requires: 'session', deny: ['agent'] },
}
const RANK: Record<string, number> = { none: 0, viewer: 1, member: 2, admin: 3, owner: 4 }

/**
 * What a principal is, for the model: `kind` as `deny_kinds` sees it; `role`
 * the role it acts with in acme (`none` for nobody, for a stranger, and in any
 * other organization a bound credential cannot answer for); `session`; `machine`
 * (a real key, not "nobody"); `access`.
 */
interface P {
  name: string
  token: string
  kind: 'human' | 'agent' | 'machine' | 'service'
  /** role in acme */
  role: string
  /** role in globex (what the same principal would hold there) */
  roleGlobex?: string
  session?: boolean
  /** a machine that is a real key (has org and role); one that is not is answered as nobody */
  key?: boolean
  access?: Access | 'junk'
  svc?: string
}

function principals(): P[] {
  const out: P[] = []
  const ids = w.u
  for (const r of [...['owner', 'admin', 'member', 'viewer', 'none'] as const]) {
    out.push({ name: `human session ${r}`, token: session(ids[r]), kind: 'human', role: r === 'none' ? 'none' : r, session: true })
  }
  out.push({ name: 'human session, owner of globex only', token: session(w.globexOwner), kind: 'human', role: 'none', roleGlobex: 'owner', session: true })
  for (const [label, access] of [['read', ['read']], ['read+write', ['read', 'write']], ['write', ['write']], ['[]', []]] as const) {
    for (const r of ['member', 'viewer'] as const) {
      out.push({ name: `human token ${r} access ${label}`, token: humanToken(ids[r], { access }), kind: 'human', role: r, access: [...access] })
    }
  }
  out.push({ name: 'human token member, no access claim', token: humanToken(ids.member), kind: 'human', role: 'member' })
  out.push({ name: 'human token admin, access junk', token: humanToken(ids.admin, { access: 'write' }), kind: 'human', role: 'admin', access: [] })
  out.push({ name: 'human token member bound to acme', token: humanToken(ids.member, { org: w.acme.id }), kind: 'human', role: 'member' })
  out.push({ name: 'human token member bound to globex', token: humanToken(ids.member, { org: w.globex.id }), kind: 'human', role: 'none' })
  for (const r of ['admin', 'member'] as const) {
    out.push({ name: `legacy assistant of ${r}`, token: legacyAssistant(ids[r]), kind: 'agent', role: r })
  }
  out.push({ name: 'legacy assistant of owner bound to globex', token: legacyAssistant(ids.owner, { org: w.globex.id }), kind: 'agent', role: 'none' })
  for (const [label, access] of [['no access claim', undefined], ['read', ['read']], ['read+write', ['read', 'write']], ['[]', []]] as const) {
    out.push({ name: `agent of member, ${label}`, token: agent('agt-1', ids.member, { access }), kind: 'agent', role: 'member', ...(access ? { access: [...access] } : {}) })
  }
  out.push({ name: 'agent of owner', token: agent('agt-2', ids.owner), kind: 'agent', role: 'owner' })
  out.push({ name: 'agent of viewer', token: agent('agt-3', ids.viewer), kind: 'agent', role: 'viewer' })
  out.push({ name: 'agent of a stranger', token: agent('agt-4', ids.none), kind: 'agent', role: 'none' })
  out.push({ name: 'agent of member bound to acme', token: agent('agt-5', ids.member, { org: w.acme.id }), kind: 'agent', role: 'member' })
  out.push({ name: 'agent of member bound to globex', token: agent('agt-6', ids.member, { org: w.globex.id }), kind: 'agent', role: 'none' })
  out.push({ name: 'agent of member bound to acme by slug', token: agent('agt-7', ids.member, { org: 'acme' }), kind: 'agent', role: 'member' })
  out.push({ name: 'agent of member bound to an org that is not there', token: agent('agt-8', ids.member, { org: 'no-such-org' }), kind: 'agent', role: 'none' })
  out.push({ name: 'agent with nobody behind it', token: agent('agt-9', undefined), kind: 'agent', role: 'none' })
  for (const role of ['viewer', 'member', 'admin', 'owner']) {
    for (const [label, access] of [['read', ['read']], ['write', ['write']], ['read+write', ['read', 'write']], ['no access claim', undefined]] as const) {
      out.push({
        name: `machine ${role} in acme, ${label}`, token: machine(`key-${role}`, { org: w.acme.id, role, ...(access ? { access } : {}) }),
        kind: 'machine', role, key: true, ...(access ? { access: [...access] } : {}),
      })
    }
  }
  out.push({ name: 'machine member bound to acme by slug', token: machine('key-slug', { org: 'acme', role: 'member' }), kind: 'machine', role: 'member', key: true })
  out.push({ name: 'machine admin of globex', token: machine('key-g', { org: w.globex.id, role: 'admin' }), kind: 'machine', role: 'none', key: true })
  out.push({ name: 'machine with no role', token: machine('key-norole', { org: w.acme.id }), kind: 'machine', role: 'none' })
  out.push({ name: 'machine with no org', token: machine('key-noorg', { role: 'admin' }), kind: 'machine', role: 'none' })
  out.push({ name: 'machine with a role that is not one', token: machine('key-badrole', { org: w.acme.id, role: 'root' }), kind: 'machine', role: 'none' })
  out.push({ name: 'service svc-a', token: service('svc-a'), kind: 'service', role: 'none', svc: 'svc-a' })
  out.push({ name: 'service svc-b', token: service('svc-b'), kind: 'service', role: 'none', svc: 'svc-b' })
  return out
}

/** The rules, written out once more. */
function expected(p: P, pol: Pol): { allowed: boolean; reason?: string } {
  if (p.kind === 'service') return pol.services?.includes(p.svc!) ? { allowed: true } : { allowed: false, reason: 'service_not_allowed' }
  if (pol.deny?.includes(p.kind as 'agent' | 'machine')) return { allowed: false, reason: 'kind_not_allowed' }
  if (pol.requires === 'session' && !p.session) return { allowed: false, reason: 'session_only' }
  if (pol.requires === 'person' && p.kind === 'machine' && p.key) return { allowed: false, reason: 'person_only' }
  if (p.access && !(pol.access === 'read' ? p.access.includes('read') || p.access.includes('write') : p.access.includes('write'))) {
    return { allowed: false, reason: 'insufficient_scope' }
  }
  if (RANK[p.role]! < RANK[pol.min]!) return { allowed: false, reason: 'insufficient_role' }
  return { allowed: true }
}

beforeAll(async () => {
  fb = await bootTestFoldBase()
  app = await makeTestApp(fb)
  w = await makeWorld(app)
  expect((await app.post('/_/apps/register', MANIFEST, APP_SVC)).status).toBe(201)
}, 30_000)
afterAll(async () => { await fb.stop() })

const check = async (token: string, action: string, scope: string, body: Record<string, unknown> = {}) => {
  const res = await app.post('/api/authz/check', { app: 'quillpath', action, scope_id: scope, ...body }, token)
  return { status: res.status, body: await json(res) }
}
const perms = async (token: string, scope: string, body: Record<string, unknown> = {}) => {
  const res = await app.post('/api/authz/permissions', { app: 'quillpath', scope_id: scope, ...body }, token)
  return { status: res.status, body: await json(res) }
}
const role = async (token: string, scope: string, query = '') => {
  const res = await app.get(`/api/authz/role?scope=${encodeURIComponent(scope)}${query}`, token)
  return { status: res.status, body: await json(res) }
}

describe('the matrix: POST /authz/check', () => {
  it('every principal × every policy gives allowed and the exact reason', async () => {
    const failures: string[] = []
    let n = 0
    for (const p of principals()) {
      for (const [action, pol] of Object.entries(POLICIES)) {
        const want = expected(p, pol)
        const got = await check(p.token, action, w.acme.id)
        n++
        const ok = got.status === 200 && got.body.allowed === want.allowed && got.body.reason === want.reason
        if (!ok) failures.push(`${p.name} × ${action}: wanted ${JSON.stringify(want)}, got ${got.status} ${JSON.stringify(got.body)}`)
      }
    }
    expect(failures).toEqual([])
    expect(n).toBeGreaterThan(600)
  }, 30_000) // 600 requests one after another: 2 s alone, more than the default 5 s on a busy machine

  it('the role shown is the role the principal acted with', async () => {
    for (const p of principals()) {
      const got = await check(p.token, 'read.viewer', w.acme.id)
      expect(got.body.role, p.name).toBe(p.kind === 'service' ? 'service' : p.role)
    }
  })

  it('an action nobody declared is no_policy for every principal, and so is an unregistered app', async () => {
    for (const p of principals()) {
      expect((await check(p.token, 'nothing.here', w.acme.id)).body, p.name).toMatchObject({ allowed: false, reason: 'no_policy' })
      expect((await check(p.token, 'read.viewer', w.acme.id, { app: 'unknown-app' })).body, p.name).toMatchObject({ allowed: false, reason: 'no_policy' })
    }
  })

  it('a scope that does not exist is 404 for everyone, bound or not', async () => {
    for (const p of principals()) expect((await check(p.token, 'read.viewer', 'no-such-scope')).status, p.name).toBe(404)
  })
})

describe('the matrix: POST /authz/permissions', () => {
  it('is exactly the actions check allows, for every principal', async () => {
    for (const p of principals()) {
      const want = Object.entries(POLICIES).filter(([, pol]) => expected(p, pol).allowed).map(([a]) => a).sort()
      const got = await perms(p.token, w.acme.id)
      expect(got.status, p.name).toBe(200)
      expect([...got.body.permissions].sort(), p.name).toEqual(want)
      expect(got.body, p.name).toMatchObject({ app: 'quillpath', scope_id: w.acme.id, role: p.kind === 'service' ? 'service' : p.role })
    }
  })

  it('what nobody is gets nothing and says role none', async () => {
    for (const name of ['agent with nobody behind it', 'machine with no role', 'machine with no org', 'machine with a role that is not one', 'agent of a stranger']) {
      const p = principals().find((x) => x.name === name)!
      expect((await perms(p.token, w.acme.id)).body, name).toEqual({ app: 'quillpath', scope_id: w.acme.id, role: 'none', permissions: [] })
    }
  })

  it('access [] may neither read nor write: no permission at all', async () => {
    for (const token of [humanToken(w.u.owner, { access: [] }), agent('a', w.u.owner, { access: [] }), machine('k', { org: w.acme.id, role: 'owner', access: [] })]) {
      expect((await perms(token, w.acme.id)).body.permissions).toEqual([])
    }
  })
})

describe('the matrix: GET /authz/role', () => {
  it('every principal gets the role it acts with, via the organization', async () => {
    for (const p of principals()) {
      const got = await role(p.token, w.acme.id)
      expect(got.status, p.name).toBe(200)
      if (p.kind === 'service') { expect(got.body, p.name).toEqual({ role: 'none' }); continue }
      if (p.role === 'none') expect(got.body, p.name).toEqual({ role: 'none' })
      else expect(got.body, p.name).toEqual({ role: p.role, via: { scope_id: w.acme.id, scope_kind: 'org' } })
    }
  })

  it('a machine\'s role is its key\'s, in its organization only', async () => {
    const key = machine('key-r', { org: w.acme.id, role: 'admin' })
    expect((await role(key, w.acme.id)).body).toEqual({ role: 'admin', via: { scope_id: w.acme.id, scope_kind: 'org' } })
    expect((await role(key, w.globex.id)).body).toEqual({ role: 'none' })
    expect((await role(key, w.acme.slug)).body.role).toBe('admin')
    expect((await role(key, 'no-such-scope')).status).toBe(404)
  })

  it('an agent is its person\'s role, and a person is their own', async () => {
    expect((await role(agent('a', w.u.member), w.acme.id)).body.role).toBe('member')
    expect((await role(agent('a', w.u.none), w.acme.id)).body.role).toBe('none')
    expect((await role(agent('a', undefined), w.acme.id)).body).toEqual({ role: 'none' })
  })

  it('a service keeps what it had: ask about a user, or about itself', async () => {
    expect((await role(service('anyone'), w.acme.id, `&user=${w.u.admin}`)).body.role).toBe('admin')
    expect((await role(service('anyone'), w.acme.id, `&user=${w.u.none}`)).body).toEqual({ role: 'none' })
    expect((await role(service('anyone'), w.acme.id)).body).toEqual({ role: 'none' })
  })

  it('nobody but a service may ask about another user; the tolerated spelling is their own person', async () => {
    for (const token of [session(w.u.member), humanToken(w.u.member), legacyAssistant(w.u.member), agent('a', w.u.member), machine('k', { org: w.acme.id, role: 'owner' })]) {
      expect((await role(token, w.acme.id, `&user=${w.u.owner}`)).status).toBe(403)
    }
    expect((await role(session(w.u.member), w.acme.id, `&user=${w.u.member}`)).body.role).toBe('member')
    expect((await role(agent('a', w.u.member), w.acme.id, `&user=${w.u.member}`)).body.role).toBe('member')
    // an agent's own id is not the person's
    expect((await role(agent('agt-x', w.u.member), w.acme.id, '&user=agt-x')).status).toBe(403)
    // a machine has no person to name
    expect((await role(machine('k', { org: w.acme.id, role: 'owner' }), w.acme.id, '&user=k')).status).toBe(403)
  })

  it('role needs a scope', async () => {
    expect((await app.get('/api/authz/role', session(w.u.owner))).status).toBe(400)
  })
})

describe('the regression: a token that is not a session is not a session', () => {
  it('a legacy assistant and an agent are refused what the same person\'s session is allowed', async () => {
    for (const action of ['session.member', 'session.noagent']) {
      expect((await check(session(w.u.member), action, w.acme.id)).body).toMatchObject({ allowed: true })
      expect((await check(legacyAssistant(w.u.member), action, w.acme.id)).body).toMatchObject({ allowed: false, reason: action === 'session.noagent' ? 'kind_not_allowed' : 'session_only' })
      expect((await check(agent('a', w.u.member), action, w.acme.id)).body).toMatchObject({ allowed: false })
    }
    expect((await check(legacyAssistant(w.u.member), 'session.member', w.acme.id)).body.reason).toBe('session_only')
    expect((await check(agent('a', w.u.member), 'session.member', w.acme.id)).body.reason).toBe('session_only')
    expect((await check(humanToken(w.u.member), 'session.member', w.acme.id)).body.reason).toBe('session_only')
  })

  it('a read-only token is refused a write action and allowed a read one', async () => {
    for (const token of [humanToken(w.u.admin, { access: ['read'] }), agent('a', w.u.admin, { access: ['read'] }), machine('k', { org: w.acme.id, role: 'admin', access: ['read'] })]) {
      expect((await check(token, 'write.member', w.acme.id)).body).toMatchObject({ allowed: false, reason: 'insufficient_scope' })
      expect((await check(token, 'read.viewer', w.acme.id)).body).toMatchObject({ allowed: true })
    }
  })

  it('a person\'s token is a person for `requires: person`, a machine is not', async () => {
    expect((await check(humanToken(w.u.member), 'person.member', w.acme.id)).body.allowed).toBe(true)
    expect((await check(agent('a', w.u.member), 'person.member', w.acme.id)).body.allowed).toBe(true)
    expect((await check(machine('k', { org: w.acme.id, role: 'owner' }), 'person.member', w.acme.id)).body).toMatchObject({ allowed: false, reason: 'person_only' })
  })

  it('what a role cache remembers is the person\'s, never the narrowing: a read-only token does not poison a session', async () => {
    const m = w.u.member
    expect((await check(humanToken(m, { access: ['read'] }), 'write.member', w.acme.id)).body.allowed).toBe(false)
    expect((await check(session(m), 'write.member', w.acme.id)).body.allowed).toBe(true)
    expect((await check(humanToken(m, { access: ['read'] }), 'write.member', w.acme.id)).body.allowed).toBe(false)
    expect((await role(agent('a', m, { org: w.globex.id }), w.acme.id)).body.role).toBe('none')
    expect((await role(session(m), w.acme.id)).body.role).toBe('member')
    expect((await role(agent('a', m, { org: w.globex.id }), w.acme.id)).body.role).toBe('none')
  })
})

describe('nobody can widen themselves through the body', () => {
  const widen = [
    { user_id: 'u-owner' },
    { credential: { kind: 'org_key', role: 'owner' } },
    { credential: { kind: 'session', scopes: ['read', 'write'] } },
    { credential: { kind: 'token', scopes: ['write'] } },
    { credential: { kind: 'session', role: 'owner' } },
    { user_id: 'u-owner', credential: { kind: 'session' } },
  ]
  const callers = (): Array<[string, string]> => [
    ['session', session(w.u.viewer)], ['human token', humanToken(w.u.viewer, { access: ['read'] })], ['legacy assistant', legacyAssistant(w.u.viewer)],
    ['agent', agent('a', w.u.viewer)], ['machine', machine('k', { org: w.acme.id, role: 'viewer', access: ['read'] })],
  ]

  it('check and permissions: 403, and nothing is decided', async () => {
    for (const [name, token] of callers()) {
      for (const extra of widen) {
        const c = await check(token, 'write.owner', w.acme.id, extra)
        const pm = await perms(token, w.acme.id, extra)
        // a machine has no person: even its own person's id is not tolerated
        expect([c.status, pm.status], `${name} ${JSON.stringify(extra)}`).toEqual([403, 403])
        expect(c.body.error).toBe('forbidden')
      }
    }
  })

  it('the tolerated spellings change nothing: own person, and a bare session credential', async () => {
    const tok = humanToken(w.u.viewer, { access: ['read'] })
    for (const extra of [{ user_id: w.u.viewer }, { credential: { kind: 'session' } }, { user_id: w.u.viewer, credential: { kind: 'session' } }]) {
      expect((await check(tok, 'write.member', w.acme.id, extra)).body).toMatchObject({ allowed: false, reason: 'insufficient_scope' })
      expect((await check(tok, 'session.member', w.acme.id, extra)).body.reason).not.toBe(undefined)
    }
    // the agent's own person is tolerated; a session credential in its body does not make it one
    const ag = agent('a', w.u.member)
    expect((await check(ag, 'session.member', w.acme.id, { user_id: w.u.member, credential: { kind: 'session' } })).body.reason).toBe('session_only')
  })

  it('a service may do all of it, as before', async () => {
    const svc = service('quillpath')
    expect((await check(svc, 'write.member', w.acme.id, { user_id: w.u.member })).body.allowed).toBe(true)
    expect((await check(svc, 'write.member', w.acme.id, { user_id: w.u.member, credential: { kind: 'token', scopes: ['read'] } })).body.reason).toBe('insufficient_scope')
    expect((await check(svc, 'write.admin', w.acme.id, { credential: { kind: 'org_key', role: 'admin' } })).body.allowed).toBe(true)
    expect((await check(svc, 'person.member', w.acme.id, { credential: { kind: 'org_key', role: 'admin' } })).body.reason).toBe('person_only')
    expect((await check(svc, 'write.member', w.acme.id, { credential: { kind: 'org_key' } })).status).toBe(400)
    expect((await check(svc, 'write.member', w.acme.id, { credential: { kind: 'token' } })).status).toBe(400)
    expect((await check(svc, 'service.owner', w.acme.id)).body.reason).toBe('service_not_allowed')
    expect((await check(service('svc-a'), 'service.owner', w.acme.id)).body.allowed).toBe(true)
  })

  it('a service describing an org_key is a machine to deny_kinds, a service describing a person is a human', async () => {
    const svc = service('quillpath')
    expect((await check(svc, 'nomachine.viewer', w.acme.id, { credential: { kind: 'org_key', role: 'admin', scopes: ['read'] } })).body.reason).toBe('kind_not_allowed')
    expect((await check(svc, 'nomachine.viewer', w.acme.id, { user_id: w.u.member, credential: { kind: 'token', scopes: ['read'] } })).body.allowed).toBe(true)
    expect((await check(svc, 'noagent.member', w.acme.id, { user_id: w.u.member, credential: { kind: 'token' } })).body.allowed).toBe(true)
  })
})

describe('bound credentials never answer for another organization', () => {
  const asked = (): Array<[string, string]> => [
    ['id', w.globex.id], ['slug', w.globex.slug], ['short id', w.globex.short_id], ['a project in it', w.globex.project],
  ]
  const bound = (): Array<[string, string]> => [
    ['agent of its owner', agent('a', w.u.owner, { org: w.acme.id })],
    ['agent bound by slug', agent('a', w.u.owner, { org: w.acme.slug })],
    ['human token bound to acme', humanToken(w.u.owner, { org: w.acme.id })],
    ['legacy assistant bound to acme', legacyAssistant(w.u.owner, { org: w.acme.id })],
    ['machine of acme', machine('k', { org: w.acme.id, role: 'owner' })],
    ['machine of acme by short id', machine('k', { org: w.acme.short_id, role: 'owner' })],
  ]

  it.each([0, 1, 2, 3])('asked about globex (variant %i): none, nothing allowed, no permissions', async (i) => {
    const scope = asked()[i]![1]
    for (const [name, token] of bound()) {
      expect((await role(token, scope)).body, `${name} role`).toEqual({ role: 'none' })
      expect((await check(token, 'read.viewer', scope)).body, `${name} check`).toMatchObject({ allowed: false, role: 'none' })
      expect((await perms(token, scope)).body, `${name} permissions`).toMatchObject({ role: 'none', permissions: [] })
    }
  })

  it('and for its own organization by id, slug, short id and a child scope: the answer it should have', async () => {
    for (const scope of [w.acme.id, w.acme.slug, w.acme.short_id, w.acme.project]) {
      for (const [name, token] of bound()) {
        expect((await role(token, scope)).body.role, `${name} ${scope}`).toBe('owner')
        expect((await check(token, 'read.viewer', scope)).body.allowed, `${name} ${scope}`).toBe(true)
      }
    }
  })

  it('an unbound credential of somebody in both organizations answers for each', async () => {
    const both = 'u-both'
    await app.post('/api/orgs/globex/members', { user_id: both, role: 'member' }, session(w.globexOwner))
    await app.post('/api/orgs/acme/members', { user_id: both, role: 'viewer' }, session(w.u.owner))
    const t = agent('a', both)
    expect((await role(t, w.acme.id)).body.role).toBe('viewer')
    expect((await role(t, w.globex.id)).body.role).toBe('member')
    const bt = agent('a', both, { org: w.globex.id })
    expect((await role(bt, w.acme.id)).body.role).toBe('none')
    expect((await role(bt, w.globex.id)).body.role).toBe('member')
  })

  it('a service is not bound by anything: it asks about any organization', async () => {
    expect((await role(service('x'), w.globex.id, `&user=${w.globexOwner}`)).body.role).toBe('owner')
  })
})

describe('deny_kinds', () => {
  it('an action that lists a kind refuses it with kind_not_allowed, whatever the role', async () => {
    const owner = w.u.owner
    expect((await check(agent('a', owner), 'noagent.member', w.acme.id)).body).toMatchObject({ allowed: false, reason: 'kind_not_allowed', min_role: 'member' })
    expect((await check(legacyAssistant(owner), 'noagent.member', w.acme.id)).body.reason).toBe('kind_not_allowed')
    expect((await check(machine('k', { org: w.acme.id, role: 'owner' }), 'nomachine.viewer', w.acme.id)).body.reason).toBe('kind_not_allowed')
    for (const t of [agent('a', owner), machine('k', { org: w.acme.id, role: 'owner' })]) {
      expect((await check(t, 'nokind.viewer', w.acme.id)).body.reason).toBe('kind_not_allowed')
    }
  })

  it('it does not touch the kinds it does not list, and humans are never denied by it', async () => {
    expect((await check(machine('k', { org: w.acme.id, role: 'member' }), 'noagent.member', w.acme.id)).body.allowed).toBe(true)
    expect((await check(agent('a', w.u.owner), 'nomachine.viewer', w.acme.id)).body.allowed).toBe(true)
    for (const action of ['noagent.member', 'nomachine.viewer', 'nokind.viewer']) {
      expect((await check(session(w.u.owner), action, w.acme.id)).body.allowed, action).toBe(true)
      expect((await check(humanToken(w.u.owner), action, w.acme.id)).body.allowed, action).toBe(true)
    }
  })

  it('it is stated before requires, scope and role', async () => {
    expect((await check(agent('a', w.u.none, { access: [] }), 'session.noagent', w.acme.id)).body.reason).toBe('kind_not_allowed')
  })

  it('the manifest shows it back, sorted and without duplicates; an action without it has no key', async () => {
    const reg = await app.post('/_/apps/register', {
      name: 'dk', origin: 'https://dk.example',
      actions: { a: { min_role: 'viewer', deny_kinds: ['machine', 'agent', 'machine'] }, b: 'viewer', c: { min_role: 'viewer', deny_kinds: [] } },
    }, service('dk'))
    expect(reg.status).toBe(201)
    const { policies } = await json<{ policies: Array<Record<string, any>> }>(await app.get('/api/apps/dk/policies', session(w.u.owner)))
    expect(policies.map((p) => [p.action, p.deny_kinds])).toEqual([['a', ['agent', 'machine']], ['b', undefined], ['c', undefined]])
  })

  it('a value that is not a kind is refused at registration', async () => {
    const res = await app.post('/_/apps/register', { name: 'dk2', origin: 'x', actions: { a: { min_role: 'viewer', deny_kinds: ['human'] } } }, service('dk2'))
    expect(res.status).toBe(400)
  })

  it('changing it is a change: re-registering updates, and the same manifest again writes nothing', async () => {
    const reg = (kinds: string[]) => app.post('/_/apps/register', { name: 'dk3', origin: 'x', actions: { a: { min_role: 'viewer', deny_kinds: kinds } } }, service('dk3'))
    const read = async () => (await json<{ policies: Array<Record<string, any>> }>(await app.get('/api/apps/dk3/policies', session(w.u.owner)))).policies[0]!
    await reg(['agent'])
    const first = await read()
    await reg(['agent'])
    expect(await read()).toEqual(first)
    await reg(['agent', 'machine'])
    expect((await read()).deny_kinds).toEqual(['agent', 'machine'])
    await reg([])
    expect((await read()).deny_kinds).toBeUndefined()
  })
})
