import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { auditOf, requireAuth } from '../lib/auth.js'
import { Role } from '@baseworks/org/events'
import { personOf, type Principal as AuthPrincipal } from '@baseworks/auth/principal'
import { actOf } from '../lib/act.js'
import { refuseServiceCall } from '../lib/service-callers.js'
import { StoreError, agentOf, type Actor, type Principal, type Store } from '../store.js'

function fail(err: unknown): never {
  if (err instanceof StoreError) throw err
  throw new StoreError(500, 'internal', (err as Error).message)
}

const CredentialBody = z.object({
  kind: z.enum(['session', 'token', 'org_key']),
  scopes: z.array(z.enum(['read', 'write'])).optional(),
  role: Role.optional(),
})

/**
 * The PDP over HTTP.
 *
 *   GET  /authz/role          the role a person holds at a scope
 *   POST /authz/check         one action: allowed or not, and why not
 *   POST /authz/permissions   every action of an app this principal may do here
 *
 * `permissions` is what a service normally uses: it asks once per person and
 * organization, keeps the answer briefly, and tests it locally with `can()`.
 * `check` is the same decision for one action.
 *
 * **Who the question is about is decided here, not taken on trust.**
 *
 *  · From a token that is not a service's, the question is about whoever the
 *    token says is acting (workspace ADR 0004), holding what the token says
 *    they hold: a person who signed in holds a session; a person's API token
 *    holds a token, limited to its `access`; an agent is its person's
 *    standing, never a session; a machine (an organization's key) is its role
 *    in its one organization. A credential bound to an organization answers
 *    for that one only. They may not name somebody else, and they may not
 *    describe their own credential — otherwise anyone signed in could walk the
 *    realm asking who holds what role where, or call a read-only key a
 *    session.
 *  · A service may ask about the person it is serving (`user_id`), and say
 *    what that person presented (`credential`), because it is the one that
 *    verified it. It may ask about an organization's key (`credential.kind:
 *    org_key`, with the key's `role`). With neither, it is asking about
 *    itself, and gets only what an app named it for.
 */
export function authzRouter(store: Store) {
  const app = new Hono()
  app.use('*', requireAuth)

  type Caller = { user_id: string; token_type?: string; principal: AuthPrincipal }
  type Asked = { user_id?: string | undefined; credential?: z.infer<typeof CredentialBody> | undefined }

  /** What a refused decision records about the caller. */
  function actorOf(p: AuthPrincipal): Actor {
    return {
      kind: p.kind, actor: p.actor, actor_id: p.id, via: p.via,
      ...(p.on_behalf_of ? { on_behalf_of: p.on_behalf_of } : {}),
      ...(p.credential_id ? { credential_id: p.credential_id } : {}),
      ...(actOf(p) ? { act: actOf(p)! } : {}),
    }
  }

  /**
   * Who a non-service token says is asking, as the PDP's principal. Never from
   * the body. Somebody the token does not stand behind (an agent with nobody
   * behind it, a machine without an organization or a role) is a person with
   * no id: answered as a non-member.
   */
  function fromToken(p: AuthPrincipal): Principal {
    const who = actorOf(p)
    const nobody: Principal = { kind: 'person', user_id: '', credential: { kind: 'token' }, who }
    const scopes = p.access ? { scopes: p.access } : {}
    const bound = p.org_id ? { bound: p.org_id } : {}
    if (p.kind === 'human') {
      return p.via === 'session'
        ? { kind: 'person', user_id: p.id, credential: { kind: 'session' }, who, ...bound }
        : { kind: 'person', user_id: p.id, credential: { kind: 'token', ...scopes }, who, ...bound }
    }
    if (p.kind === 'agent') {
      const person = personOf(p)
      return person ? { kind: 'person', user_id: person, credential: { kind: 'token', ...scopes }, who, ...bound } : nobody
    }
    if (p.kind === 'machine') {
      if (!p.org_id || !p.role || !Role.safeParse(p.role).success) return nobody
      return { kind: 'key', credential: { kind: 'org_key', role: p.role as never, ...scopes }, who, bound: p.org_id }
    }
    return nobody
  }

  /** Who a decision is about, or the reason this caller may not ask that. */
  function principal(auth: Caller, asked: Asked): Principal | { refused: string; status: 400 | 403 } {
    if (auth.token_type !== 'service') {
      if (asked.user_id && asked.user_id !== personOf(auth.principal)) return { refused: 'Only a service may ask about another user', status: 403 }
      if (asked.credential && asked.credential.kind !== 'session') return { refused: 'Only a service may describe a credential', status: 403 }
      if (asked.credential?.scopes || asked.credential?.role) return { refused: 'Only a service may describe a credential', status: 403 }
      return fromToken(auth.principal)
    }
    const who = actorOf(auth.principal)
    if (asked.credential?.kind === 'org_key') {
      if (!asked.credential.role) return { refused: 'An org_key needs the role it acts with', status: 400 }
      return { kind: 'key', credential: asked.credential, who }
    }
    if (asked.user_id) return { kind: 'person', user_id: asked.user_id, credential: asked.credential ?? { kind: 'session' }, who }
    if (asked.credential) return { refused: 'A credential is somebody\'s: name the user_id it belongs to', status: 400 }
    return { kind: 'service', identity: auth.user_id, who }
  }

  app.get('/authz/role', async (c) => {
    const scopeId = c.req.query('scope')
    if (!scopeId) return c.json({ error: 'scope required' }, 400)
    const auth = c.get('auth')
    const named = c.req.query('user')
    // A service asks about whom it names, or about itself (as ever), if it may ask at all (ADR 0013 D6).
    if (auth.token_type === 'service') {
      const refused = refuseServiceCall(c, 'authz.role')
      if (refused) return refused
      return c.json(await store.effectiveRole(named || auth.user_id, scopeId).catch(fail))
    }
    const p = auth.principal
    const person = personOf(p)
    if (named && named !== person) return c.json({ error: 'forbidden', message: 'Only a service may ask about another user' }, 403)
    const bound = p.org_id ? (await store.orgRowByRef(p.org_id))?.id ?? '' : undefined

    if (p.kind === 'machine') {
      // A key has no membership: it is its role, in its one organization.
      const orgId = await store.orgOfScope(scopeId).catch(fail)
      if (!p.org_id || !p.role || !Role.safeParse(p.role).success || bound !== orgId) return c.json({ role: 'none' })
      return c.json({ role: p.role, via: { scope_id: orgId, scope_kind: 'org' } })
    }
    if (!person) return c.json({ role: 'none' })
    const eff = await store.effectiveRole(person, scopeId).catch(fail)
    if (bound !== undefined && eff.role !== 'none' && eff.via?.scope_id !== bound) return c.json({ role: 'none' })
    // An agent of a member has that role only where the organization lets it work.
    const agent = eff.role !== 'none' && eff.via ? agentOf(fromToken(p)) : undefined
    if (agent) {
      const refusal = await store.agentRefusal(eff.via!.scope_id, agent, { record: true, audit: auditOf(c, { org_id: eff.via!.scope_id }) }).catch(fail)
      if (refusal) return c.json({ role: 'none', reason: refusal })
    }
    return c.json(eff)
  })

  app.post(
    '/authz/check',
    zValidator(
      'json',
      z.object({
        app: z.string().min(1),
        action: z.string().min(1),
        scope_id: z.string().min(1),
        user_id: z.string().optional(),
        credential: CredentialBody.optional(),
      }),
    ),
    async (c) => {
      const input = c.req.valid('json')
      const refused = refuseServiceCall(c, 'authz.check')
      if (refused) return refused
      const who = principal(c.get('auth'), input)
      if ('refused' in who) return c.json({ error: who.status === 403 ? 'forbidden' : 'bad_request', message: who.refused }, who.status)
      const { result, org_id } = await store.decide({ app: input.app, action: input.action, scope_id: input.scope_id, principal: who, audit: (org_id) => auditOf(c, { org_id }) }).catch(fail)
      if (!result.allowed) {
        // Written down without making the caller wait for it, and never at its expense.
        void store.recordDenial({
          app: input.app, action: input.action, scope_id: input.scope_id, org_id, reason: result.reason ?? 'refused',
          who: actorOf(c.get('auth').principal), request_id: c.get('request_id') ?? '',
        }, auditOf(c, { org_id })).catch((err) => console.error('[org] could not record a refused decision:', err))
      }
      return c.json(result)
    },
  )

  app.post(
    '/authz/permissions',
    zValidator(
      'json',
      z.object({
        app: z.string().min(1),
        scope_id: z.string().min(1),
        user_id: z.string().optional(),
        credential: CredentialBody.optional(),
      }),
    ),
    async (c) => {
      const input = c.req.valid('json')
      const refused = refuseServiceCall(c, 'authz.permissions')
      if (refused) return refused
      const who = principal(c.get('auth'), input)
      if ('refused' in who) return c.json({ error: who.status === 403 ? 'forbidden' : 'bad_request', message: who.refused }, who.status)
      const res = await store.permissions({ app: input.app, scope_id: input.scope_id, principal: who, audit: (org_id) => auditOf(c, { org_id }) }).catch(fail)
      return c.json(res)
    },
  )

  return app
}
