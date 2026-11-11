/**
 * What the end-to-end run showed (round 2) for org-service: the role cache keeps
 * the person's role and nothing else (narrowing comes after it); the realm
 * token, never an API token, goes on to iam; one request is one exchange.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { signHs256Jwt, parseJwtPayload } from '@baseworks/auth/jwt'
import { resetAuthExchange } from '@baseworks/auth/hono'
import { bootTestFoldBase, JWT_SECRET, makeTestApp, type TestFoldBase } from './setup.js'
import { agent, humanToken, json, makeWorld, service, session, type App, type World } from './kit.js'

let fb: TestFoldBase
beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
const saved = { ...process.env }
afterEach(() => { vi.unstubAllGlobals(); process.env = { ...saved }; resetAuthExchange() })

describe('the role cache, ON, holds the person\'s role and nothing about the credential', () => {
  it('a session, then a read-only token, then an agent, then the session again: each is decided on its own', async () => {
    process.env['ORG_ROLE_CACHE_SECONDS'] = '60'
    const app = await makeTestApp(fb)
    const w = await makeWorld(app)
    await app.post('/_/apps/register', {
      name: 'qp', origin: 'https://qp.test',
      actions: { 'doc.read': { min_role: 'viewer', access: 'read' }, 'doc.write': { min_role: 'member' }, 'doc.session': { min_role: 'member', requires: 'session' } },
    }, service('qp'))
    const m = w.u.member
    const check = async (token: string, action: string, scope = w.acme.id) => (await json(await app.post('/api/authz/check', { app: 'qp', action, scope_id: scope }, token)))
    const role = async (token: string, scope = w.acme.id) => (await json(await app.get(`/api/authz/role?scope=${scope}`, token))).role

    const ro = humanToken(m, { access: ['read'] })
    const ag = agent('agt-1', m)
    const bound = agent('agt-2', m, { org: w.globex.id })
    // the session fills the cache
    expect((await check(session(m), 'doc.write')).allowed).toBe(true)
    expect(await role(session(m))).toBe('member')
    // the read-only token is the same person and the same scope: the cached role is used, the narrowing is not skipped
    expect((await check(ro, 'doc.write')).reason).toBe('insufficient_scope')
    expect((await check(ro, 'doc.read')).allowed).toBe(true)
    expect(await role(ro)).toBe('member')
    // the agent is the person's role, never a session
    expect((await check(ag, 'doc.session')).reason).toBe('session_only')
    expect((await check(ag, 'doc.write')).allowed).toBe(true)
    // a credential bound elsewhere is nobody here, although the person's role is cached
    expect(await role(bound)).toBe('none')
    expect((await check(bound, 'doc.read')).allowed).toBe(false)
    // and none of that changed what the session gets
    expect((await check(session(m), 'doc.session')).allowed).toBe(true)
    expect(await role(session(m))).toBe('member')
    expect(await role(bound)).toBe('none')
    // a change to the membership is seen at once on this instance, for every credential
    await app.del(`/api/orgs/acme/members/${m}`, session(w.u.owner))
    for (const t of [session(m), ro, ag]) expect(await role(t)).toBe('none')
  })
})

describe('what org-service passes on to iam', () => {
  it('the realm token, never the API token; and one request is one exchange', async () => {
    process.env['JWT_SECRET'] = JWT_SECRET
    process.env['AUTH_URL'] = 'http://auth.test/api'
    process.env['AUTH_EXCHANGE_CACHE'] = 'off'
    process.env['IAM_SERVICE_URL'] = 'http://iam.test'
    resetAuthExchange()
    const app = await makeTestApp(fb)
    const w = await makeWorld(app)
    const exchanges: string[] = []
    const toIam: string[] = []
    const real = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url)
      if (u === 'http://auth.test/api/exchange-key') {
        exchanges.push(JSON.parse(String(init?.body)).token)
        return new Response(JSON.stringify({ token: signHs256Jwt({ sub: w.u.owner, type: 'assistant', kind: 'human', via: 'token', actor: `user:${w.u.owner}`, credential_id: 'tok', access: ['read'] } as never, JWT_SECRET, 300), token_type: 'bearer', expires_in: 300 }), { status: 200 })
      }
      if (u.startsWith('http://iam.test')) {
        toIam.push(String((init?.headers as Record<string, string>)['authorization']))
        return new Response(JSON.stringify({ users: [] }), { status: 200 })
      }
      return real(url as never, init)
    })
    let reached = 0
    for (const path of ['/api/orgs/acme/members', '/api/orgs/acme/invitations', '/orgs/acme/members', '/v1/orgs/acme/members']) {
      exchanges.length = 0; toIam.length = 0
      const res = await app.get(path, 'bwt_some-api-token')
      expect(res.status, path).toBe(200)
      expect(exchanges, path).toHaveLength(1)
      reached += toIam.length
      for (const h of toIam) {
        expect(h, path).not.toContain('bwt_')
        expect(parseJwtPayload(h.replace('Bearer ', ''))).toMatchObject({ sub: w.u.owner, kind: 'human', via: 'token' })
      }
    }
    // the lists do reach iam (the profile cache answers later ones), so the assertions above were not empty
    expect(reached).toBeGreaterThan(0)
  })
})
