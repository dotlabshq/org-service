/**
 * What org-service does when iam removes a person's account (0.15): says
 * whether they are the only owner of anything, and ends every membership and
 * revokes the invitations to their email. Internal routes, for iam only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bootTestFoldBase, makeTestApp, type TestFoldBase } from './setup.js'
import { agent, humanToken, json, machine, makeWorld, service, session, type App, type World } from './kit.js'

let fb: TestFoldBase
let app: App
let w: World
const saved = { ...process.env }
type Ev = { type: string; actor?: string; payload: Record<string, any>; metadata?: { audit?: Record<string, unknown> }; correlationId?: string }

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
afterEach(() => { process.env = { ...saved } })
beforeEach(async () => { app = await makeTestApp(fb); w = await makeWorld(app) })

const IAM = () => service('iam')
const sole = async (user: string, token = IAM()) => (await json<{ orgs: Array<{ id: string; slug: string }> }>(await app.get(`/_/users/${user}/sole-owner`, token))).orgs
const leave = (user: string, body: unknown = {}, token = IAM()) => app.post(`/_/users/${user}/leave-all`, body, token)
const all = async () => (await app.raw().readAll({ limit: 100_000 })) as unknown as Ev[]
const role = async (user: string) => (await json<{ orgs: unknown[] }>(await app.get('/api/orgs', session(user)))).orgs.length

describe('sole-owner', () => {
  it('lists the organizations a person alone owns, and only those', async () => {
    expect(await sole(w.u.owner)).toEqual([{ id: w.acme.id, slug: 'acme' }])
    expect(await sole(w.globexOwner)).toEqual([{ id: w.globex.id, slug: 'globex' }])
    for (const u of [w.u.admin, w.u.member, w.u.viewer, w.u.none]) expect(await sole(u)).toEqual([])
  })

  it('a second owner means the first is no longer alone', async () => {
    expect((await app.post('/api/orgs/acme/members', { user_id: w.u.admin, role: 'owner' }, session(w.u.owner))).status).toBe(201)
    expect(await sole(w.u.owner)).toEqual([])
    expect(await sole(w.u.admin)).toEqual([])
  })
})

describe('leave-all', () => {
  it('ends every membership with the reason, as service:iam, and revokes only the invitations to their email', async () => {
    await app.post('/api/orgs/globex/members', { user_id: w.u.admin, role: 'member' }, session(w.globexOwner))
    const inv = async (org: string, email: string, by: string) =>
      (await json<{ invitation: { id: string } }>(await app.post(`/api/orgs/${org}/invitations`, { email, role: 'member' }, session(by)))).invitation.id
    const mine = await inv('acme', 'adm@x.test', w.u.owner)
    const mineToo = await inv('globex', 'ADM@x.test', w.globexOwner)
    const other = await inv('acme', 'other@x.test', w.u.owner)
    expect(await role(w.u.admin)).toBe(2)
    const n = (await all()).length

    const res = await leave(w.u.admin, { email: 'adm@x.test' })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ left: 2, revoked: 2 })
    expect(await role(w.u.admin)).toBe(0)
    expect((await Promise.resolve(app.get(`/api/orgs/acme/members`, session(w.u.owner))).then((r: Response) => json<{ members: Array<{ user_id: string }> }>(r))).members.map((m: { user_id: string }) => m.user_id)).not.toContain(w.u.admin)

    const fresh = (await all()).slice(n)
    const removed = fresh.filter((e) => e.type === 'MemberRemoved')
    const revoked = fresh.filter((e) => e.type === 'InvitationRevoked')
    expect(removed).toHaveLength(2)
    expect(revoked).toHaveLength(2)
    for (const ev of [...removed, ...revoked]) {
      expect(ev.payload).toEqual({ reason: 'account_removed' })
      expect(ev.actor).toBe('service:iam')
      expect(ev.metadata?.audit).toMatchObject({ kind: 'service', actor: 'service:iam', actor_id: 'iam', via: 'client' })
    }
    const pending = (await json<{ invitations: Array<{ id: string }> }>(await app.get('/api/orgs/acme/invitations', session(w.u.owner)))).invitations.map((i) => i.id)
    expect(pending).toContain(other)
    expect(pending).not.toContain(mine)
    expect(mineToo).toBeTruthy()
  })

  it('invitations the person sent stay', async () => {
    const sent = (await json<{ invitation: { id: string } }>(await app.post('/api/orgs/acme/invitations', { email: 'new@x.test', role: 'member' }, session(w.u.admin)))).invitation.id
    expect((await leave(w.u.admin, { email: 'adm@x.test' })).status).toBe(200)
    const pending = (await json<{ invitations: Array<{ id: string }> }>(await app.get('/api/orgs/acme/invitations', session(w.u.owner)))).invitations.map((i) => i.id)
    expect(pending).toContain(sent)
  })

  it('with no email it ends the memberships and revokes nothing; a person with none is a no-op', async () => {
    expect(await json(await leave(w.u.member))).toEqual({ left: 1, revoked: 0 })
    expect(await json(await leave(w.u.none))).toEqual({ left: 0, revoked: 0 })
  })

  it('the only owner is refused with the list and nothing is written', async () => {
    const n = (await all()).length
    const res = await leave(w.u.owner, { email: 'o@x.test' })
    expect(res.status).toBe(409)
    expect(await json(res)).toMatchObject({ error: 'sole_owner', orgs: [{ id: w.acme.id, slug: 'acme' }] })
    expect((await all()).length).toBe(n)
    expect(await role(w.u.owner)).toBe(1)
  })

  it('a role remembered for the person is forgotten at once', async () => {
    const before = await app.get(`/api/authz/role?scope=${w.acme.id}`, session(w.u.member))
    expect((await json<{ role: string }>(before)).role).toBe('member')
    await leave(w.u.member)
    expect((await json<{ role: string }>(await app.get(`/api/authz/role?scope=${w.acme.id}`, session(w.u.member)))).role).toBe('none')
  })
})

describe('who may call', () => {
  it('iam only: a person, a token, an agent, a key and any other service are refused, and nothing is written', async () => {
    const n = (await all()).length
    for (const t of [session(w.u.owner), humanToken(w.u.owner), agent('agt-1', w.u.owner), machine('key-1', { org: w.acme.id, role: 'admin' }), service('billing')]) {
      expect((await app.get(`/_/users/${w.u.member}/sole-owner`, t)).status).toBe(403)
      expect((await leave(w.u.member, {}, t)).status).toBe(403)
    }
    expect((await all()).length).toBe(n)
    expect(await role(w.u.member)).toBe(1)
  })

  it('ORG_ACCOUNT_CALLERS names the services that may, replacing the default', async () => {
    process.env['ORG_ACCOUNT_CALLERS'] = 'accounts-svc'
    expect((await app.get(`/_/users/${w.u.member}/sole-owner`, service('accounts-svc'))).status).toBe(200)
    expect((await app.get(`/_/users/${w.u.member}/sole-owner`, IAM())).status).toBe(403)
  })
})
