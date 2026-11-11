/// <reference types="vitest/globals" />
import { describe, it, expect } from 'vitest'
import { AppPolicyEvents, AuthzDenialEvents } from '../events.js'
import { POLICIES, PROJECTIONS, readAppPolicies, readAuthzDenials } from '../projections.js'
import { OrgClient } from '../client.js'

describe('deny_kinds in the catalog', () => {
  const declared = { app: 'a', action: 'x', minRole: 'member', access: 'write', requires: '', services: '', at: 1 }
  it('PolicyDeclared reads an event written before 0.13 (no denyKinds) and one with it', () => {
    const schema = AppPolicyEvents.schemas.PolicyDeclared
    expect(schema.parse(declared)).toEqual(declared)
    expect(schema.parse({ ...declared, denyKinds: 'agent,machine' }).denyKinds).toBe('agent,machine')
    expect(schema.parse({ ...declared, denyKinds: '' }).denyKinds).toBe('')
    expect(schema.safeParse({ ...declared, denyKinds: 5 }).success).toBe(false)
  })
  it('the column is fed by PolicyDeclared only, so it is NULL on an older row', () => {
    expect(readAppPolicies.def.columns['deny_kinds']).toBe('text')
    expect(readAppPolicies.def.on['PolicyDeclared']).toMatchObject({ op: 'upsert', set: { deny_kinds: '$.denyKinds' } })
    expect(JSON.stringify(readAppPolicies.def.on['PolicySet'])).not.toContain('deny_kinds')
  })
})

describe('refused decisions in the catalog', () => {
  const refused = {
    app: 'a', action: 'x', scopeId: 's', orgId: 'o', reason: 'insufficient_role', kind: 'agent', actor: 'agent:dev@ada', actorId: 'a1',
    onBehalfOf: 'user:u1', via: 'token', credentialId: 'tok', requestId: 'r', at: 1,
  }
  it('DecisionRefused has the fields the spec names; onBehalfOf and credentialId may be null', () => {
    const schema = AuthzDenialEvents.schemas.DecisionRefused
    expect(AuthzDenialEvents.streamType).toBe('authz_denial')
    expect(schema.parse(refused)).toEqual(refused)
    expect(schema.parse({ ...refused, onBehalfOf: null, credentialId: null }).onBehalfOf).toBeNull()
    for (const bad of [{ ...refused, kind: 'robot' }, { ...refused, app: '' }, { ...refused, onBehalfOf: undefined }, { ...refused, at: 1.5 }]) {
      expect(schema.safeParse(bad).success).toBe(false)
    }
  })
  it('the projection is snake_case, with an admin policy', () => {
    expect(readAuthzDenials.def.name).toBe('authz_denials')
    expect(Object.keys(readAuthzDenials.def.columns).sort()).toEqual([
      'action', 'actor', 'actor_id', 'app', 'created_at', 'credential_id', 'kind', 'on_behalf_of', 'org_id', 'reason', 'request_id', 'scope_id', 'via',
    ])
    expect(PROJECTIONS.map((p) => p.def.name)).toContain('authz_denials')
    expect(POLICIES).toContainEqual({ name: 'authz_denials', role: 'admin' })
  })
})

describe('client.denials', () => {
  it('asks for the organization\'s refused decisions, with limit and cursor', async () => {
    const urls: string[] = []
    const client = new OrgClient({
      baseUrl: 'http://org.test/api', token: 't',
      fetch: (async (url: string) => { urls.push(String(url)); return new Response(JSON.stringify({ denials: [], next_cursor: null }), { status: 200 }) }) as never,
    })
    expect(await client.denials('acme')).toEqual({ denials: [], next_cursor: null })
    await client.denials('a b', { limit: 5, after: 'c=' })
    expect(urls).toEqual(['http://org.test/api/orgs/acme/denials', 'http://org.test/api/orgs/a%20b/denials?limit=5&after=c%3D'])
  })
})
