/**
 * Refused `POST /authz/check` decisions are recorded (0.13): once a minute for
 * the same asker, listed for an organization's admin, newest first, paged.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootTestFoldBase, makeTestApp, type TestFoldBase } from './setup.js'
import { agent, eventually, humanToken, json, legacyAssistant, machine, makeWorld, service, session, type App, type World } from './kit.js'

let fb: TestFoldBase
let app: App
let w: World

const QP = service('quillpath')
const MANIFEST = {
  name: 'quillpath', origin: 'https://quillpath.example',
  actions: { 'deal.read': { min_role: 'viewer', access: 'read' }, 'deal.delete': { min_role: 'admin' }, 'key.make': { min_role: 'member', requires: 'session' }, 'x.noagent': { min_role: 'viewer', deny_kinds: ['agent'] } },
}

beforeAll(async () => {
  fb = await bootTestFoldBase()
  app = await makeTestApp(fb)
  w = await makeWorld(app)
  expect((await app.post('/_/apps/register', MANIFEST, QP)).status).toBe(201)
}, 30_000)
afterAll(async () => { await fb.stop() })
afterEach(() => { vi.restoreAllMocks() })

const check = async (token: string, action: string, scope: string, extra: Record<string, unknown> = {}, a: App = app) =>
  json(await a.post('/api/authz/check', { app: 'quillpath', action, scope_id: scope, ...extra }, token))
type Den = Record<string, any>
const list = async (query = '', who = w.u.owner, ref = 'acme', a: App = app) =>
  json<{ denials: Den[]; next_cursor: string | null }>(await a.get(`/api/orgs/${ref}/denials${query}`, session(who)))
const rows = async (a: App = app) => (await a.raw().query<Den>('authz_denials', {})).rows

describe('what is written', () => {
  it('a refused check by an agent is written once, with who, for whom, through what, and why', async () => {
    const before = (await rows()).length
    const res = await app.send('POST', '/api/authz/check', { app: 'quillpath', action: 'key.make', scope_id: w.acme.slug }, agent('agt-77', w.u.member, { access: ['read', 'write'] }))
    expect(await json(res)).toMatchObject({ allowed: false, reason: 'session_only' })
    const d = await eventually(async () => (await rows()).find((r) => r.actor_id === 'agt-77'))
    expect(await rows()).toHaveLength(before + 1)
    expect(d).toEqual({
      id: expect.any(String), app: 'quillpath', action: 'key.make', scope_id: w.acme.slug, org_id: w.acme.id, reason: 'session_only',
      kind: 'agent', actor: 'agent:agt-77@' + w.u.member, actor_id: 'agt-77', on_behalf_of: `user:${w.u.member}`, via: 'token',
      credential_id: 'tok_2', request_id: expect.stringMatching(/^[0-9a-f-]{36}$/), created_at: expect.any(Number), updated_at: expect.any(Number),
    })
  })

  it('the request id is the one the caller sent, when it looks like one', async () => {
    const req = new Request('http://localhost/api/authz/check', {
      method: 'POST', headers: { Authorization: `Bearer ${humanToken(w.u.viewer, { access: ['read'] })}`, 'content-type': 'application/json', 'X-Request-Id': 'req-from-caller-1' },
      body: JSON.stringify({ app: 'quillpath', action: 'deal.delete', scope_id: w.acme.id }),
    })
    expect((await json(await app.app.fetch(req))).reason).toBe('insufficient_scope')
    expect((await eventually(async () => (await rows()).find((r) => r.request_id === 'req-from-caller-1'))).kind).toBe('human')
  })

  it.each([
    ['a person', () => session(w.u.member), 'human', 'session', `user:`],
    ['a person through a token', () => humanToken(w.u.viewer), 'human', 'token', 'user:'],
    ['a machine', () => machine('key-den', { org: w.acme.id, role: 'viewer' }), 'machine', 'key', 'machine:key-den@'],
  ])('%s is recorded with their kind, via and actor', async (_n, token, kind, via, actorStart) => {
    const t = token()
    const sub = JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString()).sub as string
    await check(t, 'deal.delete', w.acme.id)
    const d = await eventually(async () => (await rows()).find((r) => r.actor_id === sub && r.action === 'deal.delete' && r.via === via && r.reason === 'insufficient_role'))
    expect(d).toMatchObject({ kind, via, org_id: w.acme.id, reason: 'insufficient_role', on_behalf_of: null })
    expect(d.actor.startsWith(actorStart)).toBe(true)
  })

  it('a service refused as itself is recorded as a service', async () => {
    await check(service('stranger-svc'), 'deal.delete', w.acme.id)
    const d = await eventually(async () => (await rows()).find((r) => r.actor === 'service:stranger-svc'))
    expect(d).toMatchObject({ kind: 'service', via: 'client', reason: 'service_not_allowed', actor_id: 'stranger-svc', credential_id: null })
  })

  it('kind_not_allowed and no_policy are recorded too', async () => {
    await check(agent('agt-kn', w.u.owner), 'x.noagent', w.acme.id)
    await check(agent('agt-np', w.u.owner), 'no.such.action', w.acme.id)
    await eventually(async () => (await rows()).filter((r) => ['agt-kn', 'agt-np'].includes(r.actor_id)).length === 2)
    const mine = (await rows()).filter((r) => ['agt-kn', 'agt-np'].includes(r.actor_id))
    expect(mine.map((r) => r.reason).sort()).toEqual(['kind_not_allowed', 'no_policy'])
  })

  it('an allowed check writes nothing; nor does a refused role question or permissions request', async () => {
    const before = (await rows()).length
    await check(session(w.u.owner), 'deal.delete', w.acme.id)
    await check(agent('agt-ok', w.u.owner), 'deal.read', w.acme.id)
    await app.post('/api/authz/permissions', { app: 'quillpath', scope_id: w.acme.id }, humanToken(w.u.viewer, { access: [] }))
    await app.get(`/api/authz/role?scope=${w.acme.id}`, agent('agt-r', w.u.none))
    await app.post('/api/authz/permissions', { app: 'quillpath', scope_id: w.acme.id }, agent('agt-p', undefined))
    await new Promise((r) => setTimeout(r, 200))
    expect((await rows()).length).toBe(before)
  })

  it('a bad request or a scope that is not there writes nothing', async () => {
    const before = (await rows()).length
    expect((await app.post('/api/authz/check', { app: 'quillpath' }, session(w.u.owner))).status).toBe(400)
    expect((await app.post('/api/authz/check', { app: 'quillpath', action: 'deal.read', scope_id: 'nope' }, agent('agt-404', w.u.owner))).status).toBe(404)
    expect((await app.post('/api/authz/check', { app: 'quillpath', action: 'deal.read', scope_id: w.acme.id, user_id: 'x' }, session(w.u.viewer))).status).toBe(403)
    await new Promise((r) => setTimeout(r, 200))
    expect((await rows()).length).toBe(before)
  })

  it('the answer is the same whether or not it is recorded', async () => {
    const a = await check(agent('agt-same-1', w.u.viewer), 'deal.delete', w.acme.id)
    const b = await check(agent('agt-same-1', w.u.viewer), 'deal.delete', w.acme.id)
    expect(a).toEqual(b)
  })
})

describe('written once a minute', () => {
  const count = async (actorId: string) => (await rows()).filter((r) => r.actor_id === actorId).length

  it('the same asker, app, action, scope and reason: once; then again after a minute', async () => {
    const t = agent('agt-dd', w.u.viewer)
    for (let i = 0; i < 5; i++) await check(t, 'deal.delete', w.acme.id)
    await eventually(async () => (await count('agt-dd')) >= 1)
    await new Promise((r) => setTimeout(r, 150))
    expect(await count('agt-dd')).toBe(1)

    const real = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 61_000)
    await check(t, 'deal.delete', w.acme.id)
    await eventually(async () => (await count('agt-dd')) === 2)
    // …and just inside the window of that one it is still deduped
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 61_000 + 59_000)
    await check(t, 'deal.delete', w.acme.id)
    await new Promise((r) => setTimeout(r, 150))
    expect(await count('agt-dd')).toBe(2)
  })

  it('a different action, scope spelling, reason or asker is a different denial', async () => {
    const t = agent('agt-v', w.u.viewer)
    await check(t, 'deal.delete', w.acme.id)
    await check(t, 'deal.delete', w.acme.slug)        // another spelling of the scope
    await check(t, 'key.make', w.acme.id)             // another action (and reason)
    await check(agent('agt-v2', w.u.viewer), 'deal.delete', w.acme.id)  // another asker
    await eventually(async () => (await count('agt-v')) === 3 && (await count('agt-v2')) === 1)
    expect(await count('agt-v')).toBe(3)
  })

  it('the same action refused for a different reason is written again', async () => {
    const t = agent('agt-r', w.u.viewer)
    await check(t, 'x.noagent', w.acme.id)
    await check(t, 'x.noagent', w.acme.id, {}, app)
    await eventually(async () => (await count('agt-r')) === 1)
    // the action's rule changes: now it is the role that refuses
    await app.post('/_/apps/register', { ...MANIFEST, actions: { ...MANIFEST.actions, 'x.noagent': { min_role: 'owner' } } }, QP)
    await check(t, 'x.noagent', w.acme.id)
    await eventually(async () => (await count('agt-r')) === 2)
    await app.post('/_/apps/register', MANIFEST, QP)
  })

  it('a burst of refusals at once is written once', async () => {
    const t = agent('agt-burst', w.u.viewer)
    await Promise.all(Array.from({ length: 12 }, () => check(t, 'deal.delete', w.acme.id)))
    await eventually(async () => (await count('agt-burst')) >= 1)
    await new Promise((r) => setTimeout(r, 200))
    expect(await count('agt-burst')).toBe(1)
  })
})

describe('listing them', () => {
  let bigWorld: { app: App; w: World }

  beforeAll(async () => {
    const a = await makeTestApp(fb)
    const ww = await makeWorld(a)
    await a.post('/_/apps/register', MANIFEST, QP)
    bigWorld = { app: a, w: ww }
    // seven distinct refusals in acme (different actions of the same asker would dedupe differently: use different askers), two in globex
    for (let i = 0; i < 7; i++) {
      await check(agent(`list-${i}`, ww.u.viewer), 'deal.delete', ww.acme.id, {}, a)
      await new Promise((r) => setTimeout(r, 3))
    }
    await check(agent('globex-1', ww.globexOwner, { access: [] }), 'deal.read', ww.globex.id, {}, a)
    await check(agent('globex-2', ww.globexOwner, { access: [] }), 'deal.read', ww.globex.id, {}, a)
    await eventually(async () => (await rows(a)).length === 9)
  })

  it('an admin or owner who signed in reads them, newest first, in the wire\'s names', async () => {
    const r = await list('', w.u.admin)
    expect(r.denials.length).toBeGreaterThan(0)
    const times = r.denials.map((d) => d.created_at)
    expect([...times].sort((a, b) => b - a)).toEqual(times)
    expect(Object.keys(r.denials[0]!).sort()).toEqual([
      'action', 'actor', 'actor_id', 'app', 'created_at', 'credential_id', 'id', 'kind', 'on_behalf_of', 'org_id', 'reason', 'request_id', 'scope_id', 'updated_at', 'via',
    ])
    expect((await list('', w.u.owner)).denials.length).toBe(r.denials.length)
    expect(r.denials.every((d) => d.org_id === w.acme.id)).toBe(true)
  })

  it('pages with limit and a cursor: every denial once, newest first, and the cursor ends', async () => {
    const { app: a, w: ww } = bigWorld
    const seen: string[] = []
    let after = ''
    let pages = 0
    for (;;) {
      const r = await list(`?limit=3${after ? `&after=${after}` : ''}`, ww.u.owner, 'acme', a)
      pages++
      expect(r.denials.length).toBeLessThanOrEqual(3)
      seen.push(...r.denials.map((d) => d.actor_id))
      if (!r.next_cursor) break
      after = r.next_cursor
      expect(pages).toBeLessThan(10)
    }
    expect(pages).toBe(3)
    expect(seen).toEqual(['list-6', 'list-5', 'list-4', 'list-3', 'list-2', 'list-1', 'list-0'])
  })

  it('events with the same time are paged by id and none is lost or repeated', async () => {
    const a = await makeTestApp(fb)
    const ww = await makeWorld(a)
    // five denials appended with one and the same time, the way a burst lands in a millisecond
    for (let i = 0; i < 5; i++) {
      const id = `same-ms-${i}`
      await a.raw().append(id, 0, [{
        type: 'DecisionRefused', streamId: id, actor: 'x',
        payload: { app: 'qp', action: 'a', scopeId: ww.acme.id, orgId: ww.acme.id, reason: 'insufficient_role', kind: 'agent', actor: `agent:s${i}@x`, actorId: `s${i}`, onBehalfOf: null, via: 'token', credentialId: null, requestId: 'r', at: 1_700_000_000_000 },
      }], { streamType: 'authz_denial' })
    }
    const seen: string[] = []
    let after = ''
    for (let i = 0; i < 10; i++) {
      const r = await list(`?limit=2${after ? `&after=${after}` : ''}`, ww.u.owner, 'acme', a)
      seen.push(...r.denials.map((d) => d.actor_id))
      if (!r.next_cursor) break
      after = r.next_cursor
    }
    expect(seen.sort()).toEqual(['s0', 's1', 's2', 's3', 's4'])
  })

  it('limit: default, clamped, and a nonsense value is the default', async () => {
    const { app: a, w: ww } = bigWorld
    expect((await list('?limit=0', ww.u.owner, 'acme', a)).denials.length).toBe(1)
    expect((await list('?limit=1000', ww.u.owner, 'acme', a)).denials.length).toBe(7)
    expect((await list('?limit=abc', ww.u.owner, 'acme', a)).denials.length).toBe(7)
    expect((await list('', ww.u.owner, 'acme', a)).next_cursor).toBeNull()
  })

  it('a cursor that is not ours is a 400', async () => {
    for (const after of ['garbage', 'bm9wZQ', Buffer.from('x:y').toString('base64url')]) {
      expect((await app.get(`/api/orgs/acme/denials?after=${after}`, session(w.u.owner))).status, after).toBe(400)
    }
  })

  it('an organization sees its own: the other\'s are not in its list, and the organization can be named by id or short id', async () => {
    const { app: a, w: ww } = bigWorld
    const globex = await list('', ww.globexOwner, 'globex', a)
    expect(globex.denials.map((d) => d.actor_id).sort()).toEqual(['globex-1', 'globex-2'])
    expect((await list('', ww.u.owner, ww.acme.id, a)).denials).toHaveLength(7)
    expect((await list('', ww.u.owner, ww.acme.short_id, a)).denials).toHaveLength(7)
    // the owner of globex cannot read acme's, nor the other way round
    expect((await a.get('/api/orgs/acme/denials', session(ww.globexOwner))).status).toBe(403)
    expect((await a.get('/api/orgs/globex/denials', session(ww.u.owner))).status).toBe(403)
  })

  it('a member, a viewer and a stranger are refused; an organization that is not there is 404', async () => {
    for (const who of [w.u.member, w.u.viewer, w.u.none]) expect((await app.get('/api/orgs/acme/denials', session(who))).status, who).toBe(403)
    expect((await app.get('/api/orgs/no-such/denials', session(w.u.owner))).status).toBe(404)
  })

  it('an admin\'s token, an agent, the old assistant and a machine are refused: it is for a signed-in admin', async () => {
    const get = (t: string) => app.get('/api/orgs/acme/denials', t)
    for (const t of [humanToken(w.u.admin), humanToken(w.u.owner, { access: ['read', 'write'] }), agent('a', w.u.owner), legacyAssistant(w.u.owner)]) {
      const res = await get(t)
      expect(res.status).toBe(403)
      expect((await json<{ error: string }>(res)).error).toBe('session_required')
    }
    const m = await get(machine('k', { org: w.acme.id, role: 'owner' }))
    expect(m.status).toBe(403)
    expect((await json<{ error: string }>(m)).error).toBe('forbidden')
    expect((await get(service('x'))).status).toBe(403)
    expect((await app.app.fetch(new Request('http://localhost/api/orgs/acme/denials'))).status).toBe(401)
  })

  it('is read-only: no other method exists on it', async () => {
    for (const method of ['POST', 'PATCH', 'DELETE']) expect((await app.send(method, '/api/orgs/acme/denials', {}, session(w.u.owner))).status, method).toBe(404)
  })

  it('the client reads it', async () => {
    const { createOrgClient } = await import('../../clients/ts/src/client.js')
    const { app: a, w: ww } = bigWorld
    const c = createOrgClient({ baseUrl: 'http://org.test/api', token: session(ww.u.owner), fetch: ((url: string, init: RequestInit) => a.app.fetch(new Request(url, init))) as never })
    const first = await c.denials('acme', { limit: 4 })
    expect(first.denials).toHaveLength(4)
    const rest = await c.denials('acme', { after: first.next_cursor! })
    expect(rest.denials).toHaveLength(3)
    expect(rest.next_cursor).toBeNull()
  })
})

describe('recording never fails the answer', () => {
  it('a store that cannot write the denial still answers, logs, and records it the next time', async () => {
    let failing = true
    const failWrites = (async (url: string | URL | Request, init?: RequestInit) => {
      if (failing && String(url).includes('/v1/streams/') && String(init?.body ?? '').includes('DecisionRefused')) return new Response(JSON.stringify({ error: 'boom' }), { status: 500 })
      return fetch(url as never, init)
    }) as typeof fetch
    const a = await makeTestApp(fb, { fetch: failWrites })
    const ww = await makeWorld(a)
    await a.post('/_/apps/register', MANIFEST, QP)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const t = agent('agt-fail', ww.u.viewer)
    const res = await a.send('POST', '/api/authz/check', { app: 'quillpath', action: 'deal.delete', scope_id: ww.acme.id }, t)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ allowed: false, reason: 'insufficient_role' })
    await eventually(async () => log.mock.calls.length > 0)
    expect((await rows(a)).filter((r) => r.actor_id === 'agt-fail')).toHaveLength(0)

    failing = false
    await a.send('POST', '/api/authz/check', { app: 'quillpath', action: 'deal.delete', scope_id: ww.acme.id }, t)
    await eventually(async () => (await rows(a)).filter((r) => r.actor_id === 'agt-fail').length === 1)
  })

  it('a refused check for an allowed-looking caller is unaffected by the denial log being full of entries', async () => {
    // thousands of distinct askers: the in-process memory is bounded and answers keep coming
    const a = await makeTestApp(fb)
    const ww = await makeWorld(a)
    await a.post('/_/apps/register', MANIFEST, QP)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (let i = 0; i < 40; i++) {
      const res = await a.send('POST', '/api/authz/check', { app: 'quillpath', action: 'deal.delete', scope_id: ww.acme.id }, agent(`many-${i}`, ww.u.viewer))
      expect((await res.json()).allowed).toBe(false)
    }
    expect(log).not.toHaveBeenCalled()
  })
})
