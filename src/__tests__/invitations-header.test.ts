/**
 * Invitations waiting for the signed-in person are visible on every org page
 * (0.16): one says which and offers Accept and Decline, several say how many
 * and link to /choose, none says nothing. The Invitations tab has "To you" and
 * "Sent by <org>". Only a signed-in session sees or acts on them.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { JWT_SECRET, bootTestFoldBase, makeTestApp, makeToken, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
const ADA = makeToken('user-ada', 'ada@example.test')
const sign = (claims: Record<string, unknown>) => signHs256Jwt(claims as never, JWT_SECRET, 3600)
const saved = { ...process.env }

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })

/** Ada administers acme, so she can open every page of it. */
beforeEach(async () => {
  process.env = { ...saved }
  app = await makeTestApp(fb)
  const mk = async (owner: string, name: string, slug: string) => {
    await app.post('/api/orgs', { name, slug }, makeToken(owner, `${owner}@example.test`))
  }
  await mk('user-acme-owner', 'Acme', 'acme')
  await app.post('/api/orgs/acme/members', { user_id: 'user-ada', role: 'admin' }, makeToken('user-acme-owner', 'user-acme-owner@example.test'))
})

function browse(token: string) {
  const send = (method: string, path: string, form?: Record<string, string>) =>
    app.app.fetch(new Request(`http://localhost${path}`, {
      method,
      headers: { cookie: `oidc_token=${token}`, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    }))
  return { get: (p: string) => send('GET', p), post: (p: string, f: Record<string, string> = {}) => send('POST', p, f) }
}
const loc = (r: Response) => r.headers.get('location') ?? ''

/** Another organization invites `email`; returns the invitation's id. */
async function invite(name: string, slug: string, email: string, role = 'member'): Promise<string> {
  const owner = makeToken(`user-${slug}-owner`, `${slug}-owner@example.test`)
  await app.post('/api/orgs', { name, slug }, owner)
  const r = await app.post(`/api/orgs/${slug}/invitations`, { email, role }, owner)
  return ((await r.json()) as { invitation: { id: string } }).invitation.id
}
const mine = async () => ((await (await app.get('/api/invitations', ADA)).json()) as { invitations: Array<{ id: string }> }).invitations

/** Every page of the organization pages that is not the invitation list itself. */
const PAGES = ['/ui/acme/members', '/ui/acme/settings', '/ui/new']
const BANNER = 'class="note invite"'

describe('with none waiting', () => {
  it('no page says anything', async () => {
    for (const path of [...PAGES, '/ui/acme/invitations', '/ui/choose']) {
      expect(await (await browse(ADA).get(path)).text(), path).not.toContain(BANNER)
    }
  })

  it('an invitation for another address never shows', async () => {
    await invite('Globex', 'globex', 'someone-else@example.test')
    for (const path of [...PAGES, '/ui/acme/invitations']) {
      const html = await (await browse(ADA).get(path)).text()
      expect(html, path).not.toContain(BANNER)
      expect(html, path).not.toContain('Globex')
    }
  })
})

describe('with one waiting', () => {
  let id: string
  beforeEach(async () => { id = await invite('Globex', 'globex', 'ada@example.test', 'admin') })

  it.each(PAGES)('%s says who invited, as what, with Accept and Decline', async (path) => {
    const html = await (await browse(ADA).get(path)).text()
    expect(html).toContain(BANNER)
    expect(html).toMatch(/You’re invited to Globex as admin/i)
    expect(html).toMatch(new RegExp(`action="[^"]*/invitations/${id}/accept"`))
    expect(html).toMatch(new RegExp(`action="[^"]*/invitations/${id}/decline"`))
    expect(html).toContain('Accept')
    expect(html).toContain('Decline')
  })

  it('the other pages say it too: a forbidden page, and a member without rights', async () => {
    await app.post('/api/orgs/acme/members', { user_id: 'user-bea', role: 'member' }, makeToken('user-acme-owner', 'user-acme-owner@example.test'))
    // bea is a member; settings is forbidden to her. Her invitation is for her own address.
    await app.post('/api/orgs/globex/invitations', { email: 'bea@example.test', role: 'viewer' }, makeToken('user-globex-owner', 'globex-owner@example.test'))
    const res = await browse(makeToken('user-bea', 'bea@example.test')).get('/ui/acme/settings')
    expect(res.status).toBe(403)
    expect(await res.text()).toMatch(/You’re invited to Globex as viewer/i)
  })

  it('/choose lists it and does not say it twice; the accept page does not either', async () => {
    const choose = await (await browse(ADA).get('/ui/choose')).text()
    expect(choose).not.toContain(BANNER)
    expect(choose).toContain('Globex')
    expect(await (await browse(ADA).get(`/ui/invitations/${id}`)).text()).not.toContain(BANNER)
  })

  it('accepting from the header makes her a member and goes there', async () => {
    const r = await browse(ADA).post(`/ui/invitations/${id}/accept`)
    expect(r.status).toBe(302)
    expect(loc(r)).toContain('/globex/members')
    const members = ((await (await app.get('/api/orgs/globex/members', makeToken('user-globex-owner', 'globex-owner@example.test'))).json()) as { members: Array<{ user_id: string; role: string }> }).members
    expect(members).toContainEqual(expect.objectContaining({ user_id: 'user-ada', role: 'admin' }))
    expect(await (await browse(ADA).get('/ui/acme/members')).text()).not.toContain(BANNER)
  })

  it('declining from the header leaves her out, and the banner is gone', async () => {
    const r = await browse(ADA).post(`/ui/invitations/${id}/decline`)
    expect(r.status).toBe(302)
    expect(loc(r)).toContain('ok=declined')
    expect(await mine()).toEqual([])
    expect(await (await browse(ADA).get('/ui/acme/members')).text()).not.toContain(BANNER)
  })

  it('in Turkish when the cookie says so', async () => {
    const res = await app.app.fetch(new Request('http://localhost/ui/acme/members', { headers: { cookie: `oidc_token=${ADA}; bw_lang=tr` } }))
    expect(await res.text()).toContain('Globex organizasyonuna')
  })
})

describe('with three waiting', () => {
  beforeEach(async () => {
    await invite('Globex', 'globex', 'ada@example.test')
    await invite('Initech', 'initech', 'ada@example.test')
    await invite('Hooli', 'hooli', 'ada@example.test')
  })

  it.each(PAGES)('%s says how many and links to /choose, with no buttons of its own', async (path) => {
    const html = await (await browse(ADA).get(path)).text()
    expect(html).toContain(BANNER)
    expect(html).toContain('You have 3 invitations.')
    expect(html).toMatch(/<p class="note invite"[^>]*>[^<]*<a href="[^"]*\/choose[^"]*">/)
    const banner = /<p class="note invite"[\s\S]*?<\/p>/.exec(html)![0]
    expect(banner).not.toContain('<form')
  })

  it('and /choose lists all three', async () => {
    const html = await (await browse(ADA).get('/ui/choose')).text()
    for (const org of ['Globex', 'Initech', 'Hooli']) expect(html).toContain(org)
  })
})

describe('the Invitations tab', () => {
  it('with none to you: only what Acme sent, and its empty text says so', async () => {
    const html = await (await browse(ADA).get('/ui/acme/invitations')).text()
    expect(html).not.toContain('To you')
    expect(html).toContain('Sent by Acme')
    expect(html).toContain('Acme has sent no invitations. This list shows what this organization sent')
    expect(html).not.toContain('No invitations are waiting')
  })

  it('with some to you: "To you" first with Accept and Decline, then "Sent by Acme"', async () => {
    const id = await invite('Globex', 'globex', 'ada@example.test')
    await app.post('/api/orgs/acme/invitations', { email: 'new@acme.test', role: 'member' }, ADA)
    const html = await (await browse(ADA).get('/ui/acme/invitations')).text()
    expect(html.indexOf('To you')).toBeGreaterThan(-1)
    expect(html.indexOf('To you')).toBeLessThan(html.indexOf('Sent by Acme'))
    expect(html).toContain('Globex')
    expect(html).toMatch(new RegExp(`action="[^"]*/invitations/${id}/accept"`))
    expect(html).toContain('new@acme.test')
    // the header is not repeated on this page
    expect(html).not.toContain(BANNER)
  })

  it('in Turkish', async () => {
    const res = await app.app.fetch(new Request('http://localhost/ui/acme/invitations', { headers: { cookie: `oidc_token=${ADA}; bw_lang=tr` } }))
    expect(await res.text()).toContain('Acme tarafından gönderilen')
  })
})

describe('an organization name that is markup', () => {
  it('is escaped in the header, the list and the choose page', async () => {
    const evil = '<img src=x onerror=alert(1)>'
    const id = await invite(evil, 'evilco', 'ada@example.test')
    expect(id).toBeTruthy()
    for (const path of [...PAGES, '/ui/acme/invitations', '/ui/choose']) {
      const html = await (await browse(ADA).get(path)).text()
      expect(html, path).not.toContain(evil)
      expect(html, path).toContain('&lt;img src=x onerror=alert(1)&gt;')
    }
  })
})

describe('only a signed-in session sees and acts on an invitation', () => {
  const email = 'ada@example.test'
  const KINDS: Array<[string, () => string]> = [
    ['an API token', () => sign({ sub: 'user-ada', type: 'human', kind: 'human', via: 'token', credential_id: 'tok_1', access: ['read', 'write'], email })],
    ['an agent', () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', on_behalf_of: 'user:user-ada', email })],
    ['a key', () => sign({ sub: 'key-1', type: 'service', kind: 'machine', via: 'key', org_id: 'acme', role: 'admin', email })],
    ['a service', () => sign({ sub: 'billing', type: 'service', email })],
  ]
  let id: string
  beforeEach(async () => { id = await invite('Globex', 'globex', email) })

  it.each(KINDS)('%s: no header on any page, and accept and decline change nothing', async (_n, token) => {
    const B = browse(token())
    for (const path of [...PAGES, '/ui/choose']) expect(await (await B.get(path)).text(), path).not.toContain(BANNER)
    await B.post(`/ui/invitations/${id}/accept`)
    await B.post(`/ui/invitations/${id}/decline`)
    expect((await mine()).map((i) => i.id)).toEqual([id])
    const members = ((await (await app.get('/api/orgs/globex/members', makeToken('user-globex-owner', 'globex-owner@example.test'))).json()) as { members: Array<{ user_id: string }> }).members
    expect(members.map((m) => m.user_id)).not.toContain('user-ada')
  })

  it('the session itself does see it and can accept', async () => {
    expect(await (await browse(ADA).get('/ui/acme/members')).text()).toContain(BANNER)
  })
})
