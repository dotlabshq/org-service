/**
 * What the 0.13 tests share: a token for each kind of principal, as auth-service
 * and iam mint them, and an organization with a member of every role.
 */
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { JWT_SECRET, USER_ID, makeServiceToken, makeToken, type makeTestApp } from './setup.js'

export type App = Awaited<ReturnType<typeof makeTestApp>>
export type Access = Array<'read' | 'write'>

const sign = (claims: Record<string, unknown>) => signHs256Jwt(claims as never, JWT_SECRET, 3600)
const some = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))

export const session = (userId: string) => makeToken(userId)
export const humanToken = (userId: string, o: { access?: unknown; org?: string } = {}) =>
  sign(some({ sub: userId, type: 'human', kind: 'human', via: 'token', credential_id: 'tok_1', access: o.access, org_id: o.org }))
export const legacyAssistant = (userId: string, o: { org?: string } = {}) => sign(some({ sub: userId, type: 'assistant', org_id: o.org }))
export const agent = (agentId: string, person: string | undefined, o: { access?: unknown; org?: string } = {}) =>
  sign(some({
    sub: agentId, type: 'assistant', kind: 'agent', via: 'token', credential_id: 'tok_2',
    on_behalf_of: person ? `user:${person}` : undefined, access: o.access, org_id: o.org,
  }))
export const machine = (keyId: string, o: { org?: string; role?: string; access?: unknown } = {}) =>
  sign(some({ sub: keyId, type: 'service', kind: 'machine', via: 'key', credential_id: keyId, org_id: o.org, role: o.role, access: o.access }))
export const service = (name: string) => makeServiceToken(name)

export const json = async <T = Record<string, any>>(res: Response): Promise<T> => (await res.json()) as T

export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const
export const OWNER = USER_ID

export interface World {
  acme: { id: string; short_id: string; slug: string; project: string }
  globex: { id: string; short_id: string; slug: string; project: string }
  /** user ids by role in acme; `none` is nobody there. */
  u: Record<'owner' | 'admin' | 'member' | 'viewer' | 'none', string>
  /** the owner of globex only */
  globexOwner: string
}

/** acme (owner USER_ID, plus an admin, a member and a viewer) and globex (another owner). */
export async function makeWorld(app: App): Promise<World> {
  const mk = async (name: string, slug: string, owner: string) => {
    const { org } = await json<{ org: { id: string; short_id: string; slug: string } }>(await app.post('/api/orgs', { name, slug }, session(owner)))
    const { projects } = await json<{ projects: Array<{ id: string }> }>(await app.get(`/api/orgs/${slug}/workspaces/default/projects`, session(owner)))
    return { ...org, project: projects[0]!.id }
  }
  const acme = await mk('Acme', 'acme', OWNER)
  const globexOwner = 'u-globex-owner'
  const globex = await mk('Globex', 'globex', globexOwner)
  for (const [user, role] of [['u-admin', 'admin'], ['u-member', 'member'], ['u-viewer', 'viewer']] as const) {
    await app.post('/api/orgs/acme/members', { user_id: user, role }, session(OWNER))
  }
  return { acme, globex, globexOwner, u: { owner: OWNER, admin: 'u-admin', member: 'u-member', viewer: 'u-viewer', none: 'u-none' } }
}

/** Retry until `fn` returns something truthy: a recorded denial is written after the answer. */
export async function eventually<T>(fn: () => Promise<T | false | undefined | null>, ms = 4000): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > until) throw new Error('eventually: gave up')
    await new Promise((r) => setTimeout(r, 25))
  }
}
