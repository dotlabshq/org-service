import type { Context, MiddlewareHandler, Next } from 'hono'
import { createOrgClient, OrgError } from './client.js'
import type { Role } from './types.js'

/**
 * Which organisation — and optionally which scope — a request is for,
 * resolved and authorised (ADR-042 §3).
 *
 * `X-Org-Id` is a reference, not a fact. It may carry an id, a slug or a
 * short id; a console sends the id it has, a terminal that ran `use acme`
 * sends the slug. The header is never what gets stored against: the org id is
 * the storage tenant, so `acme` and the org's real id would be two tenants for
 * one organisation — whichever client wrote last. The PDP answers with the
 * scope it resolved, and that canonical id is what the service uses.
 *
 * Two shapes of the same thing:
 *
 *   resolveOrgContext  the decision, as a function — for a service whose
 *                      request pipeline is not Hono middleware (the flect
 *                      broker authenticates app tokens that are not realm
 *                      JWTs, then canonicalises the headers the same way)
 *   requireOrg         the decision as Hono middleware, for every product
 *                      service after requireAuth
 *
 * This used to be the same twenty lines in every product service. One copy
 * means one set of answers: the same codes, the same 404-not-403 for a
 * stranger, and the checks a copy tends to forget — a narrowed token's org,
 * for one.
 */

declare module 'hono' {
  interface ContextVariableMap {
    org_id: string
    org_role: Role | 'service'
    bearer: string
    scope_id?: string
    /** @deprecated Read `org_id`. Set beside it until the last service has moved to snake_case. */
    orgId: string
    /** @deprecated Read `org_role`. Set beside it until the last service has moved to snake_case. */
    orgRole: Role | 'service'
    /** @deprecated Read `scope_id`. Set beside it until the last service has moved to snake_case. */
    scopeId?: string
  }
}

export interface ResolveOrgOptions {
  /** org-service base URL, e.g. ORG_SERVICE_URL or the gateway's /v1/org. */
  base_url?: string
  /** @deprecated Read `base_url`. Accepted until the last caller has moved. */
  baseUrl?: string
  fetch?: typeof fetch
}

export interface ResolveOrgInput {
  /** The caller's token, forwarded to org-service so the PDP sees the acting user. */
  bearer: string
  /** From the verified token: who is calling, and what kind of token it is. */
  auth: {
    user_id?: string
    token_type?: 'user' | 'service' | 'assistant' | 'machine'
    org_id?: string
    /** @deprecated Read `user_id`. */
    userId?: string
    /** @deprecated Read `token_type`. */
    tokenType?: 'user' | 'service' | 'assistant' | 'machine'
    /** @deprecated Read `org_id`. */
    orgId?: string
  }
  /** `X-Org-Id` as sent. */
  orgRef: string | undefined
  /** `X-Flect-Scope` as sent, if any. */
  scopeRef?: string | undefined
}

export type ResolvedOrg = {
  ok: true
  /** The canonical org id — the tenant. */
  org_id: string
  org_role: Role | 'service'
  /** The canonical scope id, when a scope was named. */
  scope_id?: string
  /** @deprecated Read `org_id`. Same value, until the last caller has moved. */
  orgId: string
  /** @deprecated Read `org_role`. */
  orgRole: Role | 'service'
  /** @deprecated Read `scope_id`. */
  scopeId?: string
}

export type OrgRefusal = {
  ok: false
  status: 400 | 403 | 404 | 502
  error: 'org_required' | 'forbidden' | 'agent_pending_approval' | 'agent_suspended' | 'org_not_found' | 'org_mismatch' | 'scope_not_found' | 'authz_unavailable'
  message: string
}

/** The decision: a canonical org (and scope), or why not. Never throws. */
export async function resolveOrgContext(opts: ResolveOrgOptions, input: ResolveOrgInput): Promise<ResolvedOrg | OrgRefusal> {
  const { orgRef, scopeRef } = input
  const token_type = input.auth.token_type ?? input.auth.tokenType
  const bound_org = input.auth.org_id ?? input.auth.orgId
  const base_url = opts.base_url ?? opts.baseUrl
  if (!orgRef) {
    return { ok: false, status: 400, error: 'org_required', message: 'Missing X-Org-Id — run `use <org>` first' }
  }
  if (!base_url) throw new Error('resolveOrgContext needs base_url')
  const org = createOrgClient({ base_url, token: input.bearer, ...(opts.fetch ? { fetch: opts.fetch } : {}) })

  let orgId: string
  let orgRole: Role | 'service'
  if (token_type === 'service') {
    // A service is a trusted plane caller acting as itself: no membership to
    // check, and therefore no resolution either — it must name the org by its
    // id. A slug from a service would land in a tenant of its own.
    orgId = orgRef
    orgRole = 'service'
  } else {
    try {
      const { role, via, reason } = await org.effectiveRole(orgRef)
      if (role === 'none') {
        // An agent of a member that this organization does not let work: say why,
        // so a product can tell the model or the person what to do.
        if (reason === 'agent_pending_approval') {
          return { ok: false, status: 403, error: reason, message: 'This agent is waiting for approval in this organization; an owner or admin can approve it on the organization\'s Agents page' }
        }
        if (reason === 'agent_suspended') {
          return { ok: false, status: 403, error: reason, message: 'This agent is suspended in this organization; an owner or admin can allow it again on the organization\'s Agents page' }
        }
        // Not 404: the org may well exist. A non-member learns nothing more
        // than "not yours" — the PDP already hid whether `orgRef` is real by
        // answering the same way for a stranger and for a ghost.
        return { ok: false, status: 403, error: 'forbidden', message: 'Not a member of this org' }
      }
      orgId = via?.scope_id ?? orgRef
      orgRole = role
    } catch (e) {
      if (e instanceof OrgError && e.status === 404) {
        return { ok: false, status: 404, error: 'org_not_found', message: 'Active org does not exist — run `use <org>` with a valid org' }
      }
      return { ok: false, status: 502, error: 'authz_unavailable', message: (e as Error).message }
    }
  }

  // A narrowed token (auth-service `/exchange`) is restricted to one org.
  // `org_id` on it is a restriction, not a grant: membership was checked
  // above; this checks the restriction. Without it, a token narrowed to org A
  // would work in org B wherever its subject is also a member.
  if (bound_org && bound_org !== orgId) {
    return { ok: false, status: 403, error: 'org_mismatch', message: 'This token is restricted to another organisation' }
  }

  const resolved = { ok: true as const, org_id: orgId, org_role: orgRole, orgId, orgRole }
  if (!scopeRef) return resolved
  try {
    const scope = await org.scope(orgId, scopeRef)
    return { ...resolved, scope_id: scope.id, scopeId: scope.id }
  } catch (e) {
    if (e instanceof OrgError && e.status === 404) {
      return { ok: false, status: 404, error: 'scope_not_found', message: `No scope ${scopeRef} in this org — run \`use\` again` }
    }
    return { ok: false, status: 502, error: 'authz_unavailable', message: (e as Error).message }
  }
}

export interface RequireOrgOptions extends ResolveOrgOptions {
  /**
   * Whether to read `X-Flect-Scope` too and resolve it inside the org.
   * Default true; the header stays optional either way — a missing one sets
   * no scope_id, a bad one is 404.
   */
  scope?: boolean
  /** The scope header's name. Default `X-Flect-Scope`. */
  scope_header?: string
  /** @deprecated Read `scope_header`. Accepted until the last caller has moved. */
  scopeHeader?: string
}

/**
 * Hono middleware over `resolveOrgContext`. Expects `requireAuth` from
 * @baseworks/auth/hono to have run first. It forwards `c.get('realmToken')`
 * when set (so an API token never travels past the first service), else the
 * header. Afterwards the context carries `org_id`, `org_role`, `bearer` and — when `X-Flect-Scope` named one — `scope_id`,
 * and, deprecated, `orgId`, `orgRole`, `scopeId` with the same values until the last service has moved.
 */
export function requireOrg(opts: RequireOrgOptions): MiddlewareHandler {
  const scopeHeader = opts.scope_header ?? opts.scopeHeader ?? 'X-Flect-Scope'
  const readScope = opts.scope !== false

  return async (c: Context, next: Next) => {
    const auth = c.get('auth')
    if (!auth) return c.json({ error: 'unauthorized', message: 'requireOrg needs requireAuth before it' }, 401)

    // After `requireAuth` the realm token is what the request ran on: for an API
    // token (`bwt_…`) that is what auth-service exchanged it for, and it is what
    // travels on. The API token itself does not go past the first service.
    const realmToken = (c as { get(k: string): unknown }).get('realm_token') ?? (c as { get(k: string): unknown }).get('realmToken')
    const bearer = typeof realmToken === 'string' && realmToken ? realmToken : (c.req.header('Authorization') ?? '').replace(/^Bearer\s+/i, '')
    c.set('bearer', bearer)

    const r = await resolveOrgContext(opts, {
      bearer,
      auth,
      orgRef: c.req.header('X-Org-Id'),
      ...(readScope ? { scopeRef: c.req.header(scopeHeader) } : {}),
    })
    if (!r.ok) return c.json({ error: r.error, message: r.message }, r.status)

    c.set('org_id', r.org_id)
    c.set('org_role', r.org_role)
    c.set('orgId', r.org_id) // @deprecated
    c.set('orgRole', r.org_role) // @deprecated
    if (r.scope_id) {
      c.set('scope_id', r.scope_id)
      c.set('scopeId', r.scope_id) // @deprecated
    }
    return next()
  }
}
