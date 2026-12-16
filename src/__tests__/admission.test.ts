/**
 * The admission hook (0.20.0, `lib/admission.ts`): org asks the product before
 * somebody takes a seat. Only a 402 refuses; everything else lets the action
 * through. auth's `/service-token` and the product are one local server here.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootTestFoldBase, makeTestApp, makeToken, USER_ID, type TestFoldBase } from './setup.js'
import { json, makeWorld, OWNER, service, type App, type World } from './kit.js'
import { admissionProblem, watchAdmission } from '../lib/admission.js'

const LIMIT = { error: 'limit_reached', message: 'Your plan has 3 seats.', key: 'seats', count: 3, max: 3, plan: 'free', billing_url: 'https://clave.test/billing' }

let fb: TestFoldBase
let app: App
let w: World
let server: Server
let base: string
let asked: Array<{ authorization?: string; body: Record<string, any> }>
let audiences: unknown[]
/** What the product answers; `hang` never does. */
let product: { status: number; body?: unknown; raw?: string; hang?: boolean; location?: string }
let log: ReturnType<typeof vi.spyOn>

const saved = { ...process.env }

beforeAll(async () => {
  fb = await bootTestFoldBase()
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => { raw += d })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, any>
      if (req.url === '/api/service-token') {
        audiences.push(body['audience'])
        if (body['audience'] === 'not-mine') {
          res.writeHead(403, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ error: 'audience_not_allowed' }))
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ token: 'svc-token', expires_in: 300, audience: body['audience'] }))
      }
      asked.push({ authorization: req.headers.authorization, body })
      if (product.hang) return
      res.writeHead(product.status, { 'content-type': 'application/json', ...(product.location ? { location: product.location } : {}) })
      res.end(product.raw ?? (product.body === undefined ? '' : JSON.stringify(product.body)))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 30_000)
afterAll(async () => {
  server.closeAllConnections()
  await new Promise((r) => server.close(r))
  await fb.stop()
})

beforeEach(async () => {
  process.env = { ...saved }
  asked = []
  audiences = []
  product = { status: 200, body: {} }
  app = await makeTestApp(fb)
  w = await makeWorld(app)
  Object.assign(process.env, {
    AUTH_URL: `${base}/api`, ORG_AUTH_CLIENT_SECRET: 'org-secret',
    ADMISSION_URL: `${base}/admission`, ADMISSION_AUDIENCE: 'clave-api',
  })
  log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => { log.mockRestore(); process.env = { ...saved } })

const invite = (email: string, role: string, token?: string) => app.post('/api/orgs/acme/invitations', { email, role }, token)
const invitations = async () => (await json<{ invitations: Array<{ email: string; role: string }> }>(await app.get('/api/orgs/acme/invitations'))).invitations
const members = async () => (await json<{ members: Array<{ user_id: string; role: string }> }>(await app.get('/api/orgs/acme/members'))).members
const lines = () => log.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes('admission'))

describe('what the product is asked', () => {
  it('an invitation: who holds which role, before the change', async () => {
    expect((await invite('new@example.test', 'member')).status).toBe(201)
    expect(asked).toHaveLength(1)
    expect(asked[0]!.authorization).toBe('Bearer svc-token')
    expect(asked[0]!.body).toEqual({
      action: 'invite', org_id: w.acme.id, role: 'member', from_role: null,
      actor: { user_id: OWNER, actor: expect.stringContaining(OWNER) },
      owner: { user_id: OWNER, org_ids: [w.acme.id] },
      usage: { members: { owner: 1, admin: 1, member: 1, viewer: 1 }, invitations: { owner: 0, admin: 0, member: 0, viewer: 0 } },
    })
  })

  it('the same invitation again is not asked about; at another role it is, with the role it had', async () => {
    await invite('new@example.test', 'viewer')
    asked = []
    expect((await invite(' New@Example.test', 'viewer')).status).toBe(201)
    expect(asked).toHaveLength(0)
    expect((await invite('New@example.test', 'member')).status).toBe(201)
    expect(asked[0]!.body).toMatchObject({ action: 'invite', role: 'member', from_role: 'viewer', usage: { invitations: { viewer: 1, member: 0 } } })
  })

  it('a role change, and none when the role is the same', async () => {
    expect((await app.patch(`/api/orgs/acme/members/${w.u.viewer}`, { role: 'viewer' })).status).toBe(200)
    expect(asked).toHaveLength(0)
    expect((await app.patch(`/api/orgs/acme/members/${w.u.viewer}`, { role: 'member' })).status).toBe(200)
    expect(asked[0]!.body).toMatchObject({ action: 'change_role', from_role: 'viewer', role: 'member' })
  })

  it('adding a member; somebody who is in already is a role change', async () => {
    await app.post('/api/orgs/acme/members', { user_id: 'u-new', role: 'member' })
    await app.post('/api/orgs/acme/members', { user_id: w.u.viewer, role: 'admin' })
    await app.post('/api/orgs/acme/members', { user_id: w.u.member, role: 'member' })
    expect(asked.map((a) => [a.body['action'], a.body['from_role'], a.body['role']])).toEqual([['add_member', null, 'member'], ['change_role', 'viewer', 'admin']])
  })

  it('a service that may write memberships is the actor', async () => {
    process.env['ORG_MEMBERSHIP_WRITERS'] = 'zone9-api'
    expect((await app.post('/api/orgs/acme/members', { user_id: 'u-new', role: 'member' }, service('zone9-api'))).status).toBe(201)
    expect(asked[0]!.body['actor']).toEqual({ user_id: 'zone9-api', actor: 'service:zone9-api' })
    expect(asked[0]!.body['owner'].user_id).toBe(OWNER)
  })

  it('a new organization: its creator and what they own, oldest first', async () => {
    expect((await app.post('/api/orgs', { name: 'Second', slug: 'second' })).status).toBe(201)
    expect(asked[0]!.body).toMatchObject({ action: 'create_org', org_id: null, role: 'owner', from_role: null, usage: null, owner: { user_id: USER_ID, org_ids: [w.acme.id] } })
    const second = (await json<{ orgs: Array<{ id: string; slug: string }> }>(await app.get('/api/orgs'))).orgs.find((o) => o.slug === 'second')!
    asked = []
    await invite('new@example.test', 'member')
    expect(asked[0]!.body['owner'].org_ids).toEqual([w.acme.id, second.id])
  })

  it('an organization somebody is only a member of is not theirs', async () => {
    await app.post('/api/orgs', { name: 'Own', slug: 'own' }, makeToken(w.u.admin))
    expect(asked[0]!.body['owner']).toEqual({ user_id: w.u.admin, org_ids: [] })
  })

  it('accepting an invitation is not asked about: the seat was taken when it was sent', async () => {
    const { invitation } = await json<{ invitation: { id: string } }>(await invite('joiner@example.test', 'member'))
    product = { status: 402, body: LIMIT }
    asked = []
    expect((await app.post(`/api/invitations/${invitation.id}/accept`, {}, makeToken('u-joiner', 'joiner@example.test'))).status).toBeLessThan(300)
    expect(asked).toHaveLength(0)
  })

  it('nobody is asked for somebody who may not do it, nor for a member who is not there', async () => {
    expect((await invite('new@example.test', 'member', makeToken(w.u.member))).status).toBe(403)
    expect((await app.patch('/api/orgs/acme/members/u-none', { role: 'member' })).status).toBe(404)
    expect(asked).toHaveLength(0)
  })

  it('one token for the product\'s audience, kept', async () => {
    await invite('a@example.test', 'member')
    await invite('b@example.test', 'member')
    expect(asked).toHaveLength(2)
    // The token source is one per process: an earlier test may have fetched it.
    expect(audiences.length).toBeLessThanOrEqual(1)
    expect(audiences.every((a) => a === 'clave-api')).toBe(true)
  })
})

describe('a refusal', () => {
  beforeEach(() => { product = { status: 402, body: LIMIT } })

  it('is passed through, status and body, and nothing is written', async () => {
    const res = await invite('new@example.test', 'member')
    expect(res.status).toBe(402)
    expect(await res.json()).toEqual(LIMIT)
    expect(await invitations()).toEqual([])

    expect((await app.patch(`/api/orgs/acme/members/${w.u.viewer}`, { role: 'member' })).status).toBe(402)
    expect((await app.post('/api/orgs/acme/members', { user_id: 'u-new', role: 'member' })).status).toBe(402)
    expect((await members()).map((m) => [m.user_id, m.role])).toContainEqual([w.u.viewer, 'viewer'])
    expect((await members()).some((m) => m.user_id === 'u-new')).toBe(false)

    expect((await app.post('/api/orgs', { name: 'Second', slug: 'second' })).status).toBe(402)
    expect((await json<{ orgs: unknown[] }>(await app.get('/api/orgs'))).orgs).toHaveLength(1)
  })

  it('a pending invitation keeps its role when the new one is refused', async () => {
    product = { status: 200 }
    await invite('new@example.test', 'viewer')
    product = { status: 402, body: LIMIT }
    expect((await invite('new@example.test', 'member')).status).toBe(402)
    expect((await invitations()).map((i) => i.role)).toEqual(['viewer'])
  })
})

describe('anything but a 402 lets the action through, with one line', () => {
  for (const [name, answer] of [
    ['403', { status: 403, body: { error: 'forbidden' } }],
    ['401', { status: 401 }],
    ['500', { status: 500, raw: 'oops' }],
    ['a redirect', { status: 302, location: '/login' }],
    ['a 402 that is not about a limit', { status: 402, body: { error: 'payment_required' } }],
    ['a 402 that is not JSON', { status: 402, raw: '<h1>Payment Required</h1>' }],
  ] as const) {
    it(name, async () => {
      product = answer
      expect((await invite('new@example.test', 'member')).status).toBe(201)
      expect(asked).toHaveLength(1)
      expect(lines()).toHaveLength(1)
    })
  }

  it('no answer in two seconds', async () => {
    product = { status: 200, hang: true }
    const from = Date.now()
    expect((await invite('new@example.test', 'member')).status).toBe(201)
    expect(Date.now() - from).toBeLessThan(3500)
    expect(lines()[0]).toContain('no answer in 2000 ms')
  })

  it('nobody listening', async () => {
    process.env['ADMISSION_URL'] = 'http://127.0.0.1:1/admission'
    expect((await invite('new@example.test', 'member')).status).toBe(201)
    expect(lines()).toHaveLength(1)
  })

  it('no identity of org\'s own, or no audience: the product is not asked', async () => {
    delete process.env['ADMISSION_AUDIENCE']
    expect((await invite('a@example.test', 'member')).status).toBe(201)
    process.env['ADMISSION_AUDIENCE'] = 'clave-api'
    delete process.env['ORG_AUTH_CLIENT_SECRET']
    expect((await invite('b@example.test', 'member')).status).toBe(201)
    expect(asked).toHaveLength(0)
    expect(lines()).toHaveLength(2)
  })

  it('a 200 says nothing', async () => {
    await invite('new@example.test', 'member')
    expect(lines()).toEqual([])
  })
})

describe('a wrong setting is not an outage (0.20.1)', () => {
  const health = async () => (await json(await app.unauth('/healthz')))
  let n = 0
  const after = async (answer: typeof product) => {
    product = answer
    expect((await invite(`new${++n}@example.test`, 'member')).status).toBe(201)
    return { line: lines().at(-1)!, admission: (await health())['admission'] }
  }

  for (const answer of [{ status: 401 }, { status: 403 }, { status: 404 }, { status: 302, location: '/login' }, { status: 400 }, { status: 402, raw: 'x' }]) {
    it(`${answer.status} is a wrong setting, said as one`, async () => {
      const r = await after(answer)
      expect(r.line).toContain('MISCONFIGURED, no limit is applied')
      expect(r.line).toContain(`answered ${answer.status}`)
      expect(r.admission).toBe('misconfigured')
    })
  }

  for (const status of [500, 503, 429, 408]) {
    it(`${status} may pass`, async () => {
      const r = await after({ status })
      expect(r.line).not.toContain('MISCONFIGURED')
      expect(r.admission).toBe('unavailable')
    })
  }

  it('an audience auth does not let org ask for is a wrong setting; auth not answering is not', async () => {
    process.env['ADMISSION_AUDIENCE'] = 'not-mine'
    const r = await after({ status: 200 })
    expect(r.line).toContain('MISCONFIGURED')
    expect(r.line).toContain('audience_not_allowed')
    expect(asked).toHaveLength(0)
    Object.assign(process.env, { ADMISSION_AUDIENCE: 'clave-api', AUTH_URL: 'http://127.0.0.1:1/api' })
    expect((await after({ status: 200 })).admission).toBe('unavailable')
  })

  it('/healthz stays 200 and ok, says the last result, and nothing when no product is asked', async () => {
    await after({ status: 401 })
    const res = await app.unauth('/healthz')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, admission: 'misconfigured' })
    product = { status: 402, body: LIMIT }
    await invite('other@example.test', 'member')
    expect((await health())['admission']).toBe('ok') // refusing is working
    process.env['ADMISSION_URL'] = ''
    expect(await health()).not.toHaveProperty('admission')
  })
})

describe('the check at boot (0.20.1)', () => {
  let out: ReturnType<typeof vi.spyOn>
  beforeEach(() => { out = vi.spyOn(console, 'log').mockImplementation(() => undefined) })
  afterEach(() => { out.mockRestore() })
  const quick = { delay_ms: 5, max_delay_ms: 10 }

  it('asks once, about nobody, with org\'s token, when it is let in', async () => {
    await watchAdmission(quick)
    expect(asked).toEqual([{ authorization: 'Bearer svc-token', body: { action: 'check' } }])
    expect(lines()).toEqual([])
    expect((await json(await app.unauth('/healthz')))['admission']).toBe('ok')
  })

  for (const answer of [{ status: 400 }, { status: 422 }, { status: 402, body: LIMIT }]) {
    it(`${answer.status} to the check will do: org was let in`, async () => {
      product = answer
      await watchAdmission({ ...quick, attempts: 1 })
      expect(lines()).toEqual([])
    })
  }

  it('says a wrong setting once, keeps trying, and stops when it is put right', async () => {
    product = { status: 401 }
    const watching = watchAdmission(quick)
    await vi.waitFor(() => expect(asked.length).toBeGreaterThan(3))
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).toContain('MISCONFIGURED, no limit is applied until this is fixed: answered 401')
    product = { status: 204 }
    await watching
    const n = asked.length
    await new Promise((r) => setTimeout(r, 40))
    expect(asked).toHaveLength(n)
    expect(lines()).toHaveLength(1)
  })

  it('an outage that turns into a wrong setting is said again', async () => {
    product = { status: 503 }
    const watching = watchAdmission(quick)
    await vi.waitFor(() => expect(asked.length).toBeGreaterThan(1))
    product = { status: 403 }
    await vi.waitFor(() => expect(lines()).toHaveLength(2))
    product = { status: 200 }
    await watching
    expect(lines().map((l: string) => l.includes('MISCONFIGURED'))).toEqual([false, true])
  })

  it('names a missing setting, and asks nobody without ADMISSION_URL', async () => {
    delete process.env['ADMISSION_AUDIENCE']
    await watchAdmission({ ...quick, attempts: 1 })
    expect(lines()[0]).toContain('ADMISSION_AUDIENCE is not set')
    process.env['ADMISSION_URL'] = ''
    await watchAdmission(quick)
    expect(asked).toEqual([])
    expect(lines()).toHaveLength(1)
  })
})

describe('without ADMISSION_URL', () => {
  it('nobody is asked and nothing is logged', async () => {
    process.env['ADMISSION_URL'] = ''
    expect((await invite('new@example.test', 'member')).status).toBe(201)
    expect((await app.post('/api/orgs', { name: 'Second', slug: 'second' })).status).toBe(201)
    expect(asked).toHaveLength(0)
    expect(lines()).toEqual([])
  })

  it('what is missing is said at boot only when a product is named', () => {
    expect(admissionProblem({})).toBeNull()
    expect(admissionProblem({ ADMISSION_URL: 'http://p.test' })).toContain('ADMISSION_AUDIENCE')
    expect(admissionProblem({ ADMISSION_URL: 'http://p.test', ADMISSION_AUDIENCE: 'p' })).toContain('no service identity')
    expect(admissionProblem({ ADMISSION_URL: 'http://p.test', ADMISSION_AUDIENCE: 'p', AUTH_URL: 'http://auth.test/api', ORG_AUTH_CLIENT_SECRET: 's' })).toBeNull()
  })
})

describe('the pages show the product\'s sentence', () => {
  const form = (path: string, body: Record<string, string>, lang = 'en') => app.app.fetch(new Request(`http://localhost/ui${path}`, {
    method: 'POST',
    headers: { cookie: `oidc_token=${makeToken()}`, 'content-type': 'application/x-www-form-urlencoded', 'accept-language': lang },
    body: new URLSearchParams(body).toString(),
  }))
  beforeEach(() => { product = { status: 402, body: LIMIT } })

  it('on invitations, with what was typed kept', async () => {
    const res = await form('/acme/invitations', { email: 'new@example.test', role: 'admin' })
    expect(res.status).toBe(402)
    const html = await res.text()
    expect(html).toContain('Your plan has 3 seats. <a href="https://clave.test/billing">See the plan</a>')
    expect(html).toContain('value="new@example.test"')
    expect(html).toMatch(/<option value="admin" selected>/)
  })

  it('on members and on a new organization', async () => {
    const role = await form(`/acme/members/${w.u.viewer}/role`, { role: 'member' }, 'tr')
    expect(role.status).toBe(402)
    expect(await role.text()).toContain('>Planı gör</a>')
    const made = await form('/new', { name: 'Second', slug: 'second' })
    expect(made.status).toBe(402)
    const html = await made.text()
    expect(html).toContain('Your plan has 3 seats.')
    expect(html).toContain('value="Second"')
  })

  it('escapes the sentence, links https only, and has a sentence of its own', async () => {
    product = { status: 402, body: { error: 'limit_reached', message: '<script>x</script>', billing_url: 'javascript:alert(1)' } }
    const html = await (await form('/acme/invitations', { email: 'n@example.test', role: 'member' })).text()
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;')
    expect(html).not.toContain('javascript:')
    product = { status: 402, body: { error: 'limit_reached' } }
    expect(await (await form('/acme/invitations', { email: 'n@example.test', role: 'member' })).text()).toContain('The plan of this organization does not allow this.')
  })
})
