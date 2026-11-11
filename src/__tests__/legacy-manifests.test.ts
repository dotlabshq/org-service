/**
 * Manifests registered before `deny_kinds` (0.13): their events and rows carry
 * nothing about it, and decide exactly as they did.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootTestFoldBase, makeTestApp, type TestFoldBase } from './setup.js'
import { agent, json, machine, makeWorld, service, session, type App, type World } from './kit.js'

let fb: TestFoldBase
let app: App
let w: World

beforeAll(async () => {
  fb = await bootTestFoldBase()
  app = await makeTestApp(fb)
  w = await makeWorld(app)
  const raw = app.raw()
  // An app and its policies as 0.12 wrote them: PolicyDeclared with no denyKinds, and one
  // from before 0.12 (PolicySet, no access/requires/services at all).
  await raw.append('app-old', 0, [{ type: 'AppRegistered', streamId: 'app-old', actor: 'old-app', payload: { name: 'old-app', origin: 'https://old.example', at: 1 } }], { streamType: 'app' })
  const declare = (id: string, action: string, minRole: string, extra: Record<string, unknown> = {}) =>
    raw.append(id, 0, [{
      type: 'PolicyDeclared', streamId: id, actor: 'old-app',
      payload: { app: 'old-app', action, minRole, access: 'write', requires: '', services: '', at: 1, ...extra },
    }], { streamType: 'app_policy' })
  await declare('pol-1', 'thing.read', 'viewer', { access: 'read' })
  await declare('pol-2', 'thing.write', 'member')
  await declare('pol-3', 'thing.session', 'member', { requires: 'session' })
  await declare('pol-4', 'thing.svc', 'owner', { services: 'svc-x' })
  await raw.append('pol-5', 0, [{
    type: 'PolicySet', streamId: 'pol-5', actor: 'old-app', payload: { app: 'old-app', action: 'thing.legacy', minRole: 'member', at: 1 },
  }], { streamType: 'app_policy' })
}, 30_000)
afterAll(async () => { await fb.stop() })

const check = async (token: string, action: string, extra: Record<string, unknown> = {}) =>
  json(await app.post('/api/authz/check', { app: 'old-app', action, scope_id: w.acme.id, ...extra }, token))

describe('a manifest written before deny_kinds', () => {
  it('its rows have no deny_kinds, and read back with no key for it', async () => {
    const rows = (await app.raw().query<Record<string, unknown>>('app_policies', { where: { app: { eq: 'old-app' } } })).rows
    expect(rows).toHaveLength(5)
    for (const r of rows) expect(r['deny_kinds'] ?? null).toBeNull()
    const { policies } = await json<{ policies: Array<Record<string, unknown>> }>(await app.get('/api/apps/old-app/policies', session(w.u.owner)))
    for (const p of policies) expect(p).not.toHaveProperty('deny_kinds')
    expect(policies.map((p) => p['action'])).toEqual(['thing.legacy', 'thing.read', 'thing.session', 'thing.svc', 'thing.write'])
  })

  it('decides as it did for every principal: no kind is refused', async () => {
    const owner = w.u.owner
    expect(await check(session(owner), 'thing.write')).toMatchObject({ allowed: true })
    expect(await check(agent('a', owner), 'thing.write')).toMatchObject({ allowed: true })
    expect(await check(agent('a', owner), 'thing.read')).toMatchObject({ allowed: true })
    expect(await check(machine('k', { org: w.acme.id, role: 'member' }), 'thing.write')).toMatchObject({ allowed: true })
    expect(await check(machine('k', { org: w.acme.id, role: 'viewer' }), 'thing.read')).toMatchObject({ allowed: true })
    expect(await check(machine('k', { org: w.acme.id, role: 'viewer' }), 'thing.write')).toMatchObject({ allowed: false, reason: 'insufficient_role' })
    expect(await check(session(owner), 'thing.session')).toMatchObject({ allowed: true })
    expect(await check(agent('a', owner), 'thing.session')).toMatchObject({ allowed: false, reason: 'session_only' })
    expect(await check(service('svc-x'), 'thing.svc')).toMatchObject({ allowed: true })
    expect(await check(service('svc-y'), 'thing.svc')).toMatchObject({ allowed: false, reason: 'service_not_allowed' })
  })

  it('a row from before 0.12 reads as a write that anyone with the role may do, and no service', async () => {
    expect(await check(session(w.u.member), 'thing.legacy')).toMatchObject({ allowed: true })
    expect(await check(session(w.u.viewer), 'thing.legacy')).toMatchObject({ allowed: false, reason: 'insufficient_role' })
    expect(await check(agent('a', w.u.member, { access: ['read'] }), 'thing.legacy')).toMatchObject({ allowed: false, reason: 'insufficient_scope' })
    expect(await check(service('svc-x'), 'thing.legacy')).toMatchObject({ allowed: false, reason: 'service_not_allowed' })
  })

  it('permissions are the same set', async () => {
    const set = (await json<{ permissions: string[] }>(await app.post('/api/authz/permissions', { app: 'old-app', scope_id: w.acme.id }, agent('a', w.u.owner)))).permissions
    expect(set.sort()).toEqual(['thing.legacy', 'thing.read', 'thing.svc', 'thing.write'])
  })

  it('registering the same manifest again writes nothing (an old row is the same as no deny_kinds)', async () => {
    const manifest = {
      name: 'old-app', origin: 'https://old.example',
      actions: {
        'thing.read': { min_role: 'viewer', access: 'read' }, 'thing.write': 'member', 'thing.session': { min_role: 'member', requires: 'session' },
        'thing.svc': { min_role: 'owner', services: ['svc-x'] }, 'thing.legacy': { min_role: 'member', access: 'write' },
      },
    }
    const before = (await app.raw().readAll({ limit: 100_000 })).length
    expect((await app.post('/_/apps/register', manifest, service('old-app'))).status).toBe(201)
    expect((await app.raw().readAll({ limit: 100_000 })).length).toBe(before)
    expect((await app.post('/_/apps/register', { ...manifest, actions: { ...manifest.actions, 'thing.write': { min_role: 'member', deny_kinds: [] } } }, service('old-app'))).status).toBe(201)
    expect((await app.raw().readAll({ limit: 100_000 })).length).toBe(before)
  })

  it('and when the app starts using it, only that action changes', async () => {
    const manifest = {
      name: 'old-app', origin: 'https://old.example',
      actions: { 'thing.read': { min_role: 'viewer', access: 'read' }, 'thing.write': { min_role: 'member', deny_kinds: ['agent'] }, 'thing.session': { min_role: 'member', requires: 'session' }, 'thing.svc': { min_role: 'owner', services: ['svc-x'] }, 'thing.legacy': { min_role: 'member' } },
    }
    expect((await app.post('/_/apps/register', manifest, service('old-app'))).status).toBe(201)
    expect(await check(agent('a', w.u.owner), 'thing.write')).toMatchObject({ allowed: false, reason: 'kind_not_allowed' })
    expect(await check(agent('a', w.u.owner), 'thing.read')).toMatchObject({ allowed: true })
    expect(await check(machine('k', { org: w.acme.id, role: 'member' }), 'thing.write')).toMatchObject({ allowed: true })
    expect(await check(session(w.u.owner), 'thing.write')).toMatchObject({ allowed: true })
  })

  it('a denial log written before this release was never there: the organization has an empty list', async () => {
    const a = await makeTestApp(fb)
    const ww = await makeWorld(a)
    expect(await json(await a.get('/api/orgs/acme/denials', session(ww.u.owner)))).toEqual({ denials: [], next_cursor: null })
  })

  it('an event with a deny_kinds value that is not a kind is ignored, not trusted', async () => {
    await app.raw().append('pol-6', 0, [{
      type: 'PolicyDeclared', streamId: 'pol-6', actor: 'old-app',
      payload: { app: 'old-app', action: 'thing.odd', minRole: 'viewer', access: 'write', requires: '', services: '', denyKinds: 'human,root,agent', at: 1 },
    }], { streamType: 'app_policy' })
    const { policies } = await json<{ policies: Array<Record<string, any>> }>(await app.get('/api/apps/old-app/policies', session(w.u.owner)))
    expect(policies.find((p) => p['action'] === 'thing.odd')!['deny_kinds']).toEqual(['agent'])
  })
})
