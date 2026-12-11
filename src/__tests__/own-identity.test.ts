/**
 * org 0.18.0 (workspace ADR 0013): org's own identity at auth, for its foldbase
 * token and iam's `/_/agents/of-users`. A key pair (`SERVICE_PRIVATE_KEY`) when
 * set, else `ORG_AUTH_CLIENT_SECRET`; the shared secret is never read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import { orgIdentity, ownIdentity } from '../lib/own-identity.js'
import { agentsOfUsers } from '../lib/iam-agents.js'
import { realm } from './setup.js'

type Seen = { url: string; auth: string; body: Record<string, any> }
/** auth's /service-token (a realm token for org-service) and iam's /_/agents/of-users. */
const authAndIam = (seen: Seen[]) => (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input)
  seen.push({ url, auth: String(new Headers(init?.headers).get('authorization') ?? ''), body: JSON.parse(String(init?.body ?? '{}')) })
  if (url.endsWith('/service-token')) return new Response(JSON.stringify({ token: realm.sign({ sub: 'org-service', type: 'service' }, 300), expires_in: 300 }), { status: 200 })
  return new Response(JSON.stringify({ agents: [], handles: { u1: 'ada' }, removed: [] }), { status: 200 })
}) as typeof fetch

afterEach(() => { vi.unstubAllGlobals() })

describe('orgIdentity', () => {
  it('asks auth with its client secret, as org-service unless ORG_AUTH_CLIENT_ID says otherwise', async () => {
    const seen: Seen[] = []
    const t = orgIdentity({ AUTH_URL: 'http://auth.test/api', ORG_AUTH_CLIENT_SECRET: 'org-secret' }, authAndIam(seen))!
    expect(t.method).toBe('client_secret')
    expect(parseJwtPayload(await t())).toMatchObject({ sub: 'org-service', type: 'service' })
    expect(seen.map((s) => [s.url, s.body])).toEqual([['http://auth.test/api/service-token', { client_id: 'org-service', client_secret: 'org-secret', expires_in: 300 }]])
  })

  it('with SERVICE_PRIVATE_KEY it proves itself with a signed assertion and never sends the secret', async () => {
    const seen: Seen[] = []
    const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    const t = orgIdentity({ AUTH_URL: 'http://auth.test/api', AUTH_ISSUER: 'https://auth.test', SERVICE_PRIVATE_KEY: key, ORG_AUTH_CLIENT_SECRET: 'org-secret', ORG_AUTH_CLIENT_ID: 'org-prod' }, authAndIam(seen))!
    expect(t.method).toBe('private_key_jwt')
    await t()
    expect(JSON.stringify(seen)).not.toContain('org-secret')
    expect(seen[0]!.body).toMatchObject({ client_id: 'org-prod', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' })
    expect(parseJwtPayload(seen[0]!.body['client_assertion'])).toMatchObject({ iss: 'org-prod', sub: 'org-prod', aud: 'https://auth.test' })
  })

  it('no identity without AUTH_URL or a credential; JWT_SECRET is not one', () => {
    for (const env of [{}, { ORG_AUTH_CLIENT_SECRET: 's' }, { AUTH_URL: 'http://auth.test/api', JWT_SECRET: 'test-secret-32-chars-long-enough!' }]) expect(orgIdentity(env)).toBeNull()
  })

  it('ownIdentity is one per configuration: the same object while the variables stay, a new one when they change', () => {
    const env = { AUTH_URL: 'http://auth.test/api', ORG_AUTH_CLIENT_SECRET: 'a' }
    const one = ownIdentity(env)
    expect(ownIdentity({ ...env })).toBe(one)
    expect(ownIdentity({ ...env, ORG_AUTH_CLIENT_SECRET: 'b' })).not.toBe(one)
  })
})

describe('agentsOfUsers asks iam as org-service, with that identity', () => {
  it('a token from auth, then iam\'s internal route', async () => {
    const seen: Seen[] = []
    vi.stubGlobal('fetch', authAndIam(seen))
    const r = await agentsOfUsers(['u1'], { IAM_SERVICE_URL: 'http://iam.test', AUTH_URL: 'http://auth.test/api', ORG_AUTH_CLIENT_SECRET: 'q' })
    expect(r).toEqual({ agents: [], handles: { u1: 'ada' }, removed: [] })
    expect(seen.map((s) => s.url)).toEqual(['http://auth.test/api/service-token', 'http://iam.test/_/agents/of-users'])
    expect(parseJwtPayload(seen[1]!.auth.replace(/^Bearer /, ''))).toMatchObject({ sub: 'org-service', type: 'service' })
  })

  it('without an identity (only a shared secret), or with a key and no AUTH_ISSUER, it is unavailable: null, never a throw', async () => {
    const seen: Seen[] = []
    vi.stubGlobal('fetch', authAndIam(seen))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    expect(await agentsOfUsers(['u1'], { IAM_SERVICE_URL: 'http://iam.test', AUTH_URL: 'http://auth.test/api', JWT_SECRET: 'x'.repeat(32) })).toBeNull()
    expect(await agentsOfUsers(['u1'], { IAM_SERVICE_URL: 'http://iam.test', AUTH_URL: 'http://auth.test/api', SERVICE_PRIVATE_KEY: key })).toBeNull()
    expect(seen).toEqual([])
    err.mockRestore()
  })
})
