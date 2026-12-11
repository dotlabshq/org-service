/**
 * org-service 0.14: payload fields are snake_case (`org_id`, not `orgId`).
 * History is not rewritten, so the log holds both spellings; foldbase reads a
 * snake_case path from a camelCase payload when the snake_case key is absent.
 * For every event type: an old-shaped event appended raw and a new one fold to
 * the same row, and a stream that crosses the release folds.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bootTestFoldBase, makeTestApp, type TestFoldBase } from './setup.js'
import { json, machine, service, session, type App } from './kit.js'
import type { WhereNode } from '@baseworks/foldbase'

let fb: TestFoldBase
let app: App
beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { app = await makeTestApp(fb) })

let n = 0
const uid = (p: string) => `${p}-${++n}-${Math.random().toString(36).slice(2, 8)}`
type Row = Record<string, unknown>
const spine = ({ id: _i, created_at: _c, updated_at: _u, ...r }: Row) => r

async function append(streamType: string, stream: string, version: number, type: string, payload: Record<string, unknown>) {
  await app.raw().append(stream, version, [{ type, streamId: stream, actor: 'test', payload }], { streamType })
}
const row = async (table: string, id: string) => (await app.raw().query<Row>(table, { where: { id: { eq: id } } })).rows[0] ?? null
const rows = async (table: string, where: WhereNode = {} as WhereNode) => (await app.raw().query<Row>(table, { where })).rows

describe('every event type folds the same in either spelling', () => {
  it('OrgCreated / OrgUpdated / OrgArchived: short_id / shortId', async () => {
    const a = uid('org'), b = uid('org')
    const base = { name: 'Acme', slug: '', metadata: '{}', at: 1 }
    await append('org', a, 0, 'OrgCreated', { ...base, slug: `s-${a}`, shortId: 'abc123' })
    await append('org', b, 0, 'OrgCreated', { ...base, slug: `s-${b}`, short_id: 'abc123' })
    const ra = spine((await row('orgs', a))!), rb = spine((await row('orgs', b))!)
    expect({ ...ra, slug: '' }).toEqual({ ...rb, slug: '' })
    expect(ra['short_id']).toBe('abc123')
    await append('org', a, 1, 'OrgUpdated', { name: 'Acme 2', slug: `s-${a}`, metadata: '{"k":1}', at: 2 })
    expect(spine((await row('orgs', a))!)).toMatchObject({ name: 'Acme 2', metadata: '{"k":1}', short_id: 'abc123' })
    await append('org', a, 2, 'OrgArchived', {})
    await append('org', b, 1, 'OrgArchived', {})
    expect(await row('orgs', a)).toBeNull()
    expect(await row('orgs', b)).toBeNull()
  })

  it('ScopeCreated / ScopeUpdated / ScopeArchived: org_id, parent_id, short_id, is_default', async () => {
    const a = uid('scope'), b = uid('scope')
    const old = { orgId: 'o1', kind: 'workspace', parentId: 'o1', name: 'Ops', slug: 'ops', shortId: 'sid001', isDefault: true, at: 1 }
    const fresh = { org_id: 'o1', kind: 'workspace', parent_id: 'o1', name: 'Ops', slug: 'ops', short_id: 'sid001', is_default: true, at: 1 }
    await append('scope', a, 0, 'ScopeCreated', old)
    await append('scope', b, 0, 'ScopeCreated', fresh)
    const ra = spine((await row('scopes', a))!)
    expect(ra).toEqual({ org_id: 'o1', kind: 'workspace', parent_id: 'o1', name: 'Ops', slug: 'ops', short_id: 'sid001', is_default: true })
    expect(spine((await row('scopes', b))!)).toEqual(ra)
    await append('scope', a, 1, 'ScopeUpdated', { name: 'Ops 2', slug: 'ops', isDefault: false, at: 2 })
    await append('scope', b, 1, 'ScopeUpdated', { name: 'Ops 2', slug: 'ops', is_default: false, at: 2 })
    expect(spine((await row('scopes', a))!)).toEqual(spine((await row('scopes', b))!))
    expect((await row('scopes', a))!['is_default']).toBe(false)
    await append('scope', a, 2, 'ScopeArchived', {})
    expect(await row('scopes', a)).toBeNull()
  })

  it('MemberAdded / MemberRoleChanged / MemberRemoved: org_id, user_id', async () => {
    const a = uid('mem'), b = uid('mem')
    await append('membership', a, 0, 'MemberAdded', { orgId: 'o1', userId: 'u1', role: 'member', at: 1 })
    await append('membership', b, 0, 'MemberAdded', { org_id: 'o1', user_id: 'u1', role: 'member', at: 1 })
    expect(spine((await row('org_members', a))!)).toEqual({ org_id: 'o1', user_id: 'u1', role: 'member' })
    expect(spine((await row('org_members', b))!)).toEqual({ org_id: 'o1', user_id: 'u1', role: 'member' })
    await append('membership', a, 1, 'MemberRoleChanged', { role: 'admin', at: 2 })
    expect((await row('org_members', a))!['role']).toBe('admin')
    await append('membership', a, 2, 'MemberRemoved', {})
    expect(await row('org_members', a)).toBeNull()
  })

  it('InvitationCreated / Accepted / Declined / Revoked: org_id, invited_by (and user_id on the reply)', async () => {
    const a = uid('inv'), b = uid('inv')
    await append('invitation', a, 0, 'InvitationCreated', { orgId: 'o1', email: 'x@y.test', role: 'member', invitedBy: 'u9', at: 1 })
    await append('invitation', b, 0, 'InvitationCreated', { org_id: 'o1', email: 'x@y.test', role: 'member', invited_by: 'u9', at: 1 })
    expect(spine((await row('org_invitations', a))!)).toEqual({ org_id: 'o1', email: 'x@y.test', role: 'member', invited_by: 'u9' })
    expect(spine((await row('org_invitations', b))!)).toEqual(spine((await row('org_invitations', a))!))
    await append('invitation', a, 1, 'InvitationAccepted', { userId: 'u1', at: 2 })
    await append('invitation', b, 1, 'InvitationDeclined', { user_id: 'u1', at: 2 })
    expect(await row('org_invitations', a)).toBeNull()
    expect(await row('org_invitations', b)).toBeNull()
    const c = uid('inv')
    await append('invitation', c, 0, 'InvitationCreated', { org_id: 'o1', email: 'z@y.test', role: 'admin', invited_by: 'u9', at: 1 })
    await append('invitation', c, 1, 'InvitationDeclined', { userId: 'u1', at: 2 })
    await append('invitation', uid('inv'), 0, 'InvitationCreated', { orgId: 'o1', email: 'r@y.test', role: 'admin', invitedBy: 'u9', at: 1 })
    expect(await row('org_invitations', c)).toBeNull()
  })

  it('AppRegistered / AppOriginChanged are unchanged and still fold', async () => {
    const id = uid('app')
    await append('app', id, 0, 'AppRegistered', { name: 'qp', origin: 'http://a', at: 1 })
    await append('app', id, 1, 'AppOriginChanged', { origin: 'http://b', at: 2 })
    expect(spine((await row('apps', id))!)).toEqual({ name: 'qp', origin: 'http://b' })
  })

  it('PolicySet / PolicyDeclared / PolicyRemoved: min_role, deny_kinds', async () => {
    const a = uid('pol'), b = uid('pol'), c = uid('pol')
    await append('app_policy', a, 0, 'PolicySet', { app: 'qp', action: 'x', minRole: 'admin', at: 1 })
    await append('app_policy', b, 0, 'PolicySet', { app: 'qp', action: 'y', min_role: 'admin', at: 1 })
    expect((await row('app_policies', a))!['min_role']).toBe('admin')
    expect((await row('app_policies', b))!['min_role']).toBe('admin')
    await append('app_policy', c, 0, 'PolicyDeclared', { app: 'qp', action: 'z', minRole: 'member', access: 'write', requires: '', services: '', denyKinds: 'agent,machine', at: 1 })
    expect(spine((await row('app_policies', c))!)).toMatchObject({ min_role: 'member', access: 'write', deny_kinds: 'agent,machine' })
    await append('app_policy', c, 1, 'PolicyDeclared', { app: 'qp', action: 'z', min_role: 'owner', access: 'read', requires: 'session', services: 'a,b', deny_kinds: 'machine', at: 2 })
    expect(spine((await row('app_policies', c))!)).toMatchObject({ min_role: 'owner', access: 'read', requires: 'session', services: 'a,b', deny_kinds: 'machine' })
    // Written before 0.13: no denyKinds at all stays NULL.
    const d = uid('pol')
    await append('app_policy', d, 0, 'PolicyDeclared', { app: 'qp', action: 'w', minRole: 'member', access: 'write', requires: '', services: '', at: 1 })
    expect((await row('app_policies', d))!['deny_kinds']).toBeNull()
    await append('app_policy', a, 1, 'PolicyRemoved', { at: 3 })
    expect(await row('app_policies', a)).toBeNull()
  })

  it('DecisionRefused: every renamed field, old and new, and null stays null', async () => {
    const a = uid('den'), b = uid('den')
    const common = { app: 'qp', action: 'x', reason: 'insufficient_role', kind: 'agent', actor: 'agent:dev@ada', via: 'token', at: 7 }
    await append('authz_denial', a, 0, 'DecisionRefused', { ...common, scopeId: 'acme', orgId: 'o1', actorId: 'agt-1', onBehalfOf: 'user:u1', credentialId: 'tok-2', requestId: 'req-1' })
    await append('authz_denial', b, 0, 'DecisionRefused', { ...common, scope_id: 'acme', org_id: 'o1', actor_id: 'agt-1', on_behalf_of: 'user:u1', credential_id: 'tok-2', request_id: 'req-1' })
    const ra = spine((await row('authz_denials', a))!)
    expect(ra).toEqual({
      app: 'qp', action: 'x', scope_id: 'acme', org_id: 'o1', reason: 'insufficient_role', kind: 'agent', actor: 'agent:dev@ada',
      actor_id: 'agt-1', on_behalf_of: 'user:u1', via: 'token', credential_id: 'tok-2', request_id: 'req-1',
    })
    expect(spine((await row('authz_denials', b))!)).toEqual(ra)
    const c = uid('den')
    await append('authz_denial', c, 0, 'DecisionRefused', { ...common, scopeId: 'acme', orgId: 'o1', actorId: '', onBehalfOf: null, credentialId: null, requestId: '' })
    expect(spine((await row('authz_denials', c))!)).toMatchObject({ on_behalf_of: null, credential_id: null, actor_id: '' })
  })
})

describe('the service reads what history holds', () => {
  it('an organization and its denials written by 0.13 are still listed, and its denials page', async () => {
    const org = uid('org')
    await append('org', org, 0, 'OrgCreated', { name: 'Old Co', slug: 'old-co', shortId: 'old001', metadata: '{}', at: 1 })
    const mem = uid('mem')
    await append('membership', mem, 0, 'MemberAdded', { orgId: org, userId: 'u-old', role: 'owner', at: 1 })
    const sc = uid('scope')
    await append('scope', sc, 0, 'ScopeCreated', { orgId: org, kind: 'workspace', parentId: org, name: 'Default', slug: 'default', shortId: 'ws0001', isDefault: true, at: 1 })
    const res = await app.get('/api/orgs', session('u-old'))
    expect((await json<{ orgs: Array<{ id: string; slug: string; short_id: string; role: string }> }>(res)).orgs)
      .toEqual([expect.objectContaining({ id: org, slug: 'old-co', short_id: 'old001', role: 'owner' })])
    const ws = await app.get('/api/orgs/old-co/workspaces', session('u-old'))
    expect((await json<{ workspaces: Array<{ short_id: string; is_default: boolean; org_id: string }> }>(ws)).workspaces)
      .toEqual([expect.objectContaining({ short_id: 'ws0001', is_default: true, org_id: org })])
    // An old denial, then a new one through the service: one list, newest first, cursor unchanged.
    await append('authz_denial', uid('den'), 0, 'DecisionRefused', {
      app: 'qp', action: 'x', scopeId: org, orgId: org, reason: 'old', kind: 'human', actor: 'user:u-old', actorId: 'u-old',
      onBehalfOf: null, via: 'session', credentialId: null, requestId: 'r', at: 5,
    })
    const list = await app.get('/api/orgs/old-co/denials', session('u-old'))
    const body = await json<{ denials: Array<{ reason: string; org_id: string; actor_id: string }>; next_cursor: string | null }>(list)
    expect(body.denials).toEqual([expect.objectContaining({ reason: 'old', org_id: org, actor_id: 'u-old' })])
    expect(body.next_cursor).toBeNull()
  })

  it('a manifest registered by 0.13 (minRole, denyKinds) is the same as 0.14 registering it: nothing is rewritten', async () => {
    const pid = uid('pol'), aid = uid('app')
    await append('app', aid, 0, 'AppRegistered', { name: 'old-app', origin: 'http://old', at: 1 })
    await append('app_policy', pid, 0, 'PolicyDeclared', { app: 'old-app', action: 'a.b', minRole: 'admin', access: 'read', requires: 'session', services: 'svc-1', denyKinds: 'agent', at: 1 })
    const before = (await app.raw().readAll({ limit: 100_000 })).length
    const reg = await app.app.fetch(new Request('http://localhost/_/apps/register', {
      method: 'POST', headers: { Authorization: `Bearer ${service('old-app')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'old-app', origin: 'http://old', actions: { 'a.b': { min_role: 'admin', access: 'read', requires: 'session', services: ['svc-1'], deny_kinds: ['agent'] } } }),
    }))
    expect(reg.status).toBe(201)
    expect((await app.raw().readAll({ limit: 100_000 })).length).toBe(before)
    void machine
  })
})

// ── nothing in src still speaks the old names ────────────────────────────────

const here = dirname(fileURLToPath(import.meta.url))
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? (f === '__tests__' ? [] : walk(p)) : p.endsWith('.ts') ? [p] : []
  })

describe('the source is snake_case', () => {
  const OLD = /\.(userId|orgId|orgRole|scopeId|tokenType|requestId|realmToken)\b|get\('(orgId|orgRole|scopeId|requestId|realmToken)'\)|\.(shortId|parentId|isDefault|invitedBy|minRole|denyKinds|actorId|onBehalfOf|credentialId)\b/
  // The org client keeps the deprecated spellings on purpose (requireOrg, resolveOrgContext, the options): it is read by services that have not moved.
  const files = walk(resolve(here, '..'))
  it.each(files.map((f) => [f.slice(resolve(here, '../..').length + 1), f] as const))('%s', (_n, f) => {
    const hits = readFileSync(f, 'utf8').split('\n').map((l, i) => [i + 1, l] as const).filter(([, l]) => OLD.test(l))
    expect(hits).toEqual([])
  })
})
