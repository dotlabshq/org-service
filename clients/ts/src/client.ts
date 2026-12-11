import type {
  Organization,
  Scope,
  Membership,
  Invitation,
  Role,
  ScopeKind,
  RegisteredApp,
  AppPolicy,
  AppManifest,
  ActionSpec,
  Access,
  Requires,
  Credential,
  PermissionSet,
  EffectiveRole,
  CheckResult,
  AuthzDenial,
  DenyKind,
  AgentPolicy,
  AgentStanding,
  MemberRef,
  Directory,
} from './types.js'

export type {
  AgentPolicy,
  AgentRefusal,
  AgentState,
  AgentStanding,
  AgentStandingRow,
  MemberAgentsRow,
  MemberRef,
  Directory,
  DirectoryAgent,
  DirectoryMember,
  DirectoryStanding,
  ResolvedMember,
  AuthzDenial,
  AuthzDenialRow,
  DenyKind,
  Organization,
  Scope,
  Workspace,
  Project,
  Environment,
  Membership,
  Invitation,
  Role,
  ScopeKind,
  OrgRow,
  ScopeRow,
  MemberRow,
  InvitationRow,
  RegisteredApp,
  AppPolicy,
  AppPolicyRow,
  AppRow,
  AppManifest,
  EffectiveRole,
  CheckResult,
  Credential,
  PermissionSet,
} from './types.js'

/** Forwarded end-user identity (X-Auth-*) for a trusted service caller. */
export interface AuthContext {
  uid?: string
  role?: string
  email?: string
}

export interface OrgClientOptions {
  /** Base URL of org-service (resolved by the SDK, e.g. ORG_SERVICE_URL). */
  base_url?: string
  /** @deprecated Read `base_url`. Accepted until the last caller has moved. */
  baseUrl?: string
  /** Bearer token — the caller's service or user token. */
  token?: string
  /** Forwarded end-user identity. */
  auth?: AuthContext
  /**
   * Where org-service's internal routes are (`/_`), for the calls only another
   * service makes: `registerApp`. Unset, it is worked out from `baseUrl` — the
   * service's own address with `/api` (or the older `/v1`) replaced by `/_`. A gateway address has
   * no internal routes behind it, on purpose: reach org-service directly.
   */
  internal_url?: string
  /** @deprecated Read `internal_url`. Accepted until the last caller has moved. */
  internalUrl?: string
  /** Injectable fetch (tests / non-global environments). */
  fetch?: typeof fetch
}

/** Thrown on any non-2xx response from org-service. */
export class OrgError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'OrgError'
  }
}

/** Minimal ApiClient shape — structurally compatible with @baseworks/cli. */
export interface HttpClient {
  api<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T>
  get<T>(path: string, headers?: Record<string, string>): Promise<T>
  post<T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T>
  patch<T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T>
  del<T>(path: string, headers?: Record<string, string>): Promise<T>
}

/**
 * Typed HTTP client for org-service. Zod-free at the boundary (the service
 * validates); this is a thin, ergonomic wrapper over the REST surface. The
 * `.http` accessor exposes a generic ApiClient the CLI plugin consumes.
 */
/**
 * Paths here are the service's own — `/orgs`, not `/v1/orgs`.
 *
 * A service mounts its routes at its root and a gateway publishes it at
 * `/v1/<name>`, stripping that prefix before the request arrives (ADR-042 §4),
 * so a service never encodes where it happens to be mounted and neither does
 * its client. `baseUrl` is wherever the service answers: the gateway mount, or
 * the service itself.
 *
 * This means a server old enough to serve only the legacy `/v1` mount will not
 * answer this client. Both mounts exist today; the legacy one is transitional.
 */
export class OrgClient {
  private readonly baseUrl: string
  private readonly internalUrl: string
  private readonly fetchImpl: typeof fetch
  constructor(private readonly opts: OrgClientOptions) {
    const base = opts.base_url ?? opts.baseUrl
    if (!base) throw new Error('OrgClient needs base_url')
    this.baseUrl = base.replace(/\/$/, '')
    // `/api` is the mount; `/v1` is the older one some callers still name.
    this.internalUrl = ((opts.internal_url ?? opts.internalUrl) ?? `${this.baseUrl.replace(/\/(api|v1)$/, '')}/_`).replace(/\/$/, '')
    this.fetchImpl = opts.fetch ?? globalThis.fetch
  }

  /** Return a new client that forwards a different end-user identity. */
  withAuth(auth: AuthContext): OrgClient {
    return new OrgClient({ ...this.opts, auth })
  }

  private headers(json: boolean, extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = {}
    if (json) h['Content-Type'] = 'application/json'
    if (this.opts.token) h['Authorization'] = `Bearer ${this.opts.token}`
    if (this.opts.auth?.uid) h['X-Auth-UID'] = this.opts.auth.uid
    if (this.opts.auth?.role) h['X-Auth-Role'] = this.opts.auth.role
    if (this.opts.auth?.email) h['X-Auth-Email'] = this.opts.auth.email
    return { ...h, ...extra }
  }

  async api<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}, base = this.baseUrl): Promise<T> {
    const res = await this.fetchImpl(`${base}${path}`, {
      method,
      headers: this.headers(body !== undefined, extra),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    if (res.status === 204) return null as T
    const text = await res.text()
    const data = text ? (JSON.parse(text) as unknown) : undefined
    if (!res.ok) {
      const e = (data ?? {}) as { error?: string | { code?: string; message?: string }; message?: string }
      const code = typeof e.error === 'string' ? e.error : e.error?.code ?? 'error'
      const msg = typeof e.error === 'object' ? e.error?.message : e.message
      throw new OrgError(res.status, code, msg)
    }
    return data as T
  }

  /** Generic ApiClient (get/post/patch/del) — used by the CLI plugin. */
  get http(): HttpClient {
    return {
      api: this.api.bind(this),
      get: <T>(p: string, h?: Record<string, string>) => this.api<T>('GET', p, undefined, h),
      post: <T>(p: string, b: unknown, h?: Record<string, string>) => this.api<T>('POST', p, b, h),
      patch: <T>(p: string, b: unknown, h?: Record<string, string>) => this.api<T>('PATCH', p, b, h),
      del: <T>(p: string, h?: Record<string, string>) => this.api<T>('DELETE', p, undefined, h),
    }
  }

  // ── organizations ─────────────────────────────────────────────────────────

  async listOrgs(): Promise<Organization[]> {
    const { orgs } = await this.api<{ orgs: Organization[] }>('GET', '/orgs')
    return orgs
  }
  async getOrg(ref: string): Promise<Organization> {
    const { org } = await this.api<{ org: Organization }>('GET', `/orgs/${ref}`)
    return org
  }
  async createOrg(input: { name: string; slug?: string }): Promise<Organization> {
    const { org } = await this.api<{ org: Organization }>('POST', '/orgs', input)
    return org
  }
  async updateOrg(ref: string, input: { name?: string; slug?: string }): Promise<Organization> {
    const { org } = await this.api<{ org: Organization }>('PATCH', `/orgs/${ref}`, input)
    return org
  }
  async deleteOrg(ref: string): Promise<void> {
    await this.api('DELETE', `/orgs/${ref}`)
  }
  async setOrgMetadata(ref: string, patch: Record<string, unknown>): Promise<void> {
    await this.api('PATCH', `/orgs/${ref}/metadata`, patch)
  }
  async deleteOrgMetadataKey(ref: string, key: string): Promise<void> {
    await this.api('DELETE', `/orgs/${ref}/metadata/${key}`)
  }

  // ── memberships ───────────────────────────────────────────────────────────

  async listMembers(ref: string): Promise<Membership[]> {
    const { members } = await this.api<{ members: Membership[] }>('GET', `/orgs/${ref}/members`)
    return members
  }
  async addMember(ref: string, input: { user_id: string; role: Role }): Promise<Membership> {
    const { member } = await this.api<{ member: Membership }>('POST', `/orgs/${ref}/members`, input)
    return member
  }
  /** Change a member's role. 404 if they are not a member; adding is `addMember`. */
  async changeMemberRole(ref: string, userId: string, role: Role): Promise<Membership> {
    const { member } = await this.api<{ member: Membership }>(
      'PATCH', `/orgs/${encodeURIComponent(ref)}/members/${encodeURIComponent(userId)}`, { role },
    )
    return member
  }

  async removeMember(ref: string, userId: string): Promise<void> {
    await this.api('DELETE', `/orgs/${ref}/members/${userId}`)
  }

  /**
   * Who these names or emails are, among this organization's members only (at
   * most 50): an exact email or a name without regard to case, or (0.17.1) an
   * agent: `name@handle`, `agent:name@handle` or a bare agent name. Each ref
   * comes back as `member`, `agent`, `ambiguous` (with its candidates), `unborn`
   * (a member's agent that does not exist yet) or `none`, in the order asked. A member, or an agent of one that may read, may ask.
   */
  async resolveMembers(ref: string, refs: string[]): Promise<MemberRef[]> {
    const { results } = await this.api<{ results: MemberRef[] }>('POST', `/orgs/${encodeURIComponent(ref)}/members/resolve`, { refs })
    return results
  }

  /**
   * The organization's people and their agents, for its members (and a member's
   * agent that may read): who, with role, email, name and handle; which agents,
   * whose, and each one's standing here (`none` for one never seen). It only
   * reads; approving stays with an owner or admin on the Agents tab.
   */
  async directory(ref: string): Promise<Directory> {
    return this.api<Directory>('GET', `/orgs/${encodeURIComponent(ref)}/directory`)
  }

  // ── agents' standing (0.17) ────────────────────────────────────────────────

  /** What the organization asks of an agent, the agents it has seen and the members whose agents are allowed. Owner or admin. */
  async listAgents(ref: string): Promise<{ agent_policy: AgentPolicy; agents: AgentStanding[]; allowed_members: string[] }> {
    return this.api('GET', `/orgs/${encodeURIComponent(ref)}/agents`)
  }
  /** Choose what the organization asks of an agent. Owner or admin, signed in. */
  async setAgentPolicy(ref: string, agent_policy: AgentPolicy): Promise<AgentPolicy> {
    const r = await this.api<{ agent_policy: AgentPolicy }>('PUT', `/orgs/${encodeURIComponent(ref)}/agent-policy`, { agent_policy })
    return r.agent_policy
  }
  /** Let one agent work here (also takes back a suspension). Owner or admin, signed in. */
  async approveAgent(ref: string, agentId: string): Promise<void> {
    await this.api('POST', `/orgs/${encodeURIComponent(ref)}/agents/${encodeURIComponent(agentId)}/approve`, {})
  }
  /** Stop one agent working in this organization; it keeps working elsewhere. Owner or admin, signed in. */
  async suspendAgent(ref: string, agentId: string): Promise<void> {
    await this.api('POST', `/orgs/${encodeURIComponent(ref)}/agents/${encodeURIComponent(agentId)}/suspend`, {})
  }
  /** Under policy `member`: allow, or stop allowing, every agent of one member. Owner or admin, signed in. */
  async allowMemberAgents(ref: string, userId: string, allow = true): Promise<void> {
    await this.api(allow ? 'POST' : 'DELETE', `/orgs/${encodeURIComponent(ref)}/members/${encodeURIComponent(userId)}/agents`, allow ? {} : undefined)
  }

  // ── invitations ─────────────────────────────────────────────────────────────

  /** Pending invitations for an org (owner/admin). */
  async listInvitations(ref: string): Promise<Invitation[]> {
    const { invitations } = await this.api<{ invitations: Invitation[] }>('GET', `/orgs/${ref}/invitations`)
    return invitations
  }
  /** Invite an email to an org with a role (owner/admin). Idempotent per email. */
  async createInvitation(ref: string, input: { email: string; role: Role }): Promise<Invitation> {
    const { invitation } = await this.api<{ invitation: Invitation }>('POST', `/orgs/${ref}/invitations`, input)
    return invitation
  }
  /** Revoke a pending invitation (owner/admin). */
  async revokeInvitation(ref: string, id: string): Promise<void> {
    await this.api('DELETE', `/orgs/${ref}/invitations/${id}`)
  }
  /** The caller's own pending invitations, matched on their token email claim. */
  async listMyInvitations(): Promise<Invitation[]> {
    const { invitations } = await this.api<{ invitations: Invitation[] }>('GET', '/invitations')
    return invitations
  }
  /** Accept an invitation addressed to the caller's email → become a member. */
  /** Refuse an invitation addressed to you. Not the same as the org revoking it. */
  async declineInvitation(id: string): Promise<void> {
    await this.api('POST', `/invitations/${encodeURIComponent(id)}/decline`, {})
  }

  async acceptInvitation(id: string): Promise<Membership> {
    const { member } = await this.api<{ member: Membership }>('POST', `/invitations/${id}/accept`, {})
    return member
  }

  // ── scopes (workspaces / projects / environments) ──────────────────────────

  async listWorkspaces(orgRef: string): Promise<Scope[]> {
    const { workspaces } = await this.api<{ workspaces: Scope[] }>('GET', `/orgs/${orgRef}/workspaces`)
    return workspaces
  }
  async createWorkspace(orgRef: string, input: { name: string; slug?: string }): Promise<Scope> {
    const { workspace } = await this.api<{ workspace: Scope }>('POST', `/orgs/${orgRef}/workspaces`, input)
    return workspace
  }
  async listProjects(orgRef: string, wsRef: string): Promise<Scope[]> {
    const { projects } = await this.api<{ projects: Scope[] }>('GET', `/orgs/${orgRef}/workspaces/${wsRef}/projects`)
    return projects
  }
  async createProject(orgRef: string, wsRef: string, input: { name: string; slug?: string }): Promise<Scope> {
    const { project } = await this.api<{ project: Scope }>('POST', `/orgs/${orgRef}/workspaces/${wsRef}/projects`, input)
    return project
  }
  async listEnvironments(orgRef: string, wsRef: string, projRef: string): Promise<Scope[]> {
    const { envs } = await this.api<{ envs: Scope[] }>('GET', `/orgs/${orgRef}/workspaces/${wsRef}/projects/${projRef}/envs`)
    return envs
  }
  async createEnvironment(orgRef: string, wsRef: string, projRef: string, input: { name: string; slug?: string }): Promise<Scope> {
    const { env } = await this.api<{ env: Scope }>('POST', `/orgs/${orgRef}/workspaces/${wsRef}/projects/${projRef}/envs`, input)
    return env
  }

  /**
   * A scope anywhere in an org by its short id (or id) — what a caller holding
   * only a scope's name, with no path to it, resolves through.
   */
  async scope(orgRef: string, ref: string): Promise<Scope> {
    const { scope } = await this.api<{ scope: Scope }>('GET', `/orgs/${encodeURIComponent(orgRef)}/scopes/${encodeURIComponent(ref)}`)
    return scope
  }

  // ── PDP (access decisions + app registry) ──────────────────────────────────

  /**
   * The effective role a user holds at a scope (org role, inherited downward).
   * `user_id` naming somebody other than the caller needs a service token.
   */
  async effectiveRole(scopeId: string, userId?: string): Promise<EffectiveRole> {
    const q = new URLSearchParams({ scope: scopeId, ...(userId ? { user: userId } : {}) })
    return this.api<EffectiveRole>('GET', `/authz/role?${q}`)
  }

  /**
   * Ask the PDP whether one app action is allowed at a scope. Deny-by-default:
   * an action the app never declared is refused (`reason: 'no_policy'`).
   *
   * From a person's token this is about that person. A service may name the
   * person it is serving (`user_id`) and say what they presented
   * (`credential`), or ask about an organization's key
   * (`credential: { kind: 'org_key', role }`); with neither it asks about
   * itself. Prefer `permissions()` when a request checks more than one thing.
   */
  async check(input: { app: string; action: string; scope_id?: string; user_id?: string; credential?: Credential; /** @deprecated Read `scope_id`. */ scopeId?: string; /** @deprecated Read `user_id`. */ userId?: string }): Promise<CheckResult> {
    const scope_id = input.scope_id ?? input.scopeId
    if (!scope_id) throw new Error('check needs scope_id')
    const user_id = input.user_id ?? input.userId
    return this.api<CheckResult>('POST', '/authz/check', {
      app: input.app,
      action: input.action,
      scope_id,
      ...(user_id ? { user_id } : {}),
      ...(input.credential ? { credential: input.credential } : {}),
    })
  }

  /**
   * Everything a principal may do in an app at an organization, decided by
   * org-service in one answer. Fetch it once per principal and organization,
   * keep it briefly (`permissionReader`), and test it with `can()` from
   * `@baseworks/core/permissions`. Who may ask about whom is as for `check`.
   */
  async permissions(input: { app: string; scope_id?: string; user_id?: string; credential?: Credential; /** @deprecated Read `scope_id`. */ scopeId?: string; /** @deprecated Read `user_id`. */ userId?: string }): Promise<PermissionSet> {
    const scope_id = input.scope_id ?? input.scopeId
    if (!scope_id) throw new Error('permissions needs scope_id')
    const user_id = input.user_id ?? input.userId
    return this.api<PermissionSet>('POST', '/authz/permissions', {
      app: input.app,
      scope_id,
      ...(user_id ? { user_id } : {}),
      ...(input.credential ? { credential: input.credential } : {}),
    })
  }

  /**
   * The refused `check` decisions of an organization, newest first. Needs an
   * owner or admin who signed in. Page with `after` = the previous answer's
   * `next_cursor`.
   */
  async denials(orgRef: string, opts: { limit?: number; after?: string } = {}): Promise<{ denials: AuthzDenial[]; next_cursor: string | null }> {
    const q = new URLSearchParams()
    if (opts.limit) q.set('limit', String(opts.limit))
    if (opts.after) q.set('after', opts.after)
    return this.api('GET', `/orgs/${encodeURIComponent(orgRef)}/denials${q.size ? `?${q}` : ''}`)
  }

  /**
   * Register (or refresh) an app's policy manifest: its actions and the
   * minimum role each asks for. Call it once at boot.
   *
   * **Only the app itself may.** The client's token must be a service token
   * whose identity is `manifest.name` (or one org-service was told speaks for
   * it, `ORG_APP_REGISTRARS`); a person's token is refused. The route is
   * internal (`/_/apps/register`), so `baseUrl` must be org-service's own
   * address, not a gateway's.
   */
  async registerApp(manifest: AppManifest): Promise<RegisteredApp> {
    const { app } = await this.api<{ app: RegisteredApp }>('POST', '/apps/register', manifest, {}, this.internalUrl)
    return app
  }

  async listApps(): Promise<RegisteredApp[]> {
    const { apps } = await this.api<{ apps: RegisteredApp[] }>('GET', '/apps')
    return apps
  }

  async listAppPolicies(name: string): Promise<AppPolicy[]> {
    const { policies } = await this.api<{ policies: AppPolicy[] }>('GET', `/apps/${encodeURIComponent(name)}/policies`)
    return policies
  }
}

/**
 * Permission sets, remembered for a short while.
 *
 * A service asks org-service what a principal may do once, and answers every
 * check in the next few seconds from memory. `key` says whose answer it is —
 * the credential (`credentialKey(principal)`, which carries the person, how
 * they proved it, what it is limited to and whom it acts for) and the
 * organization — so two credentials never share an entry.
 *
 * What this costs: a change in someone's role, or in the app's rules, is seen
 * here at most `ttl_seconds` later (default 30). A failed fetch is never
 * remembered and is never an empty set that looks like an answer: it throws,
 * and the caller refuses the request.
 *
 * **Key it on the credential, not the person** (`credentialKey(principal)` from
 * `@baseworks/auth/principal`): a session and a read-only token of the same
 * person must not share an answer, or the token inherits what the session was
 * just allowed.
 *
 *   const perms = permissionReader({ ttl_seconds: 30 })
 *   const key = `${credentialKey(c.get('auth').principal)}:${orgId}`
 *   const set = await perms.read(key, () => org.permissions({ app: 'quillpath', scope_id: orgId }))
 *   if (!can(set, 'deal.delete')) return c.json({ error: 'forbidden' }, 403)
 */
export function permissionReader(opts: {
  ttl_seconds?: number
  max_entries?: number
  now?: () => number
  /** @deprecated Read `ttl_seconds`. Accepted until the last caller has moved. */
  ttlSeconds?: number
  /** @deprecated Read `max_entries`. Accepted until the last caller has moved. */
  maxEntries?: number
} = {}) {
  const ttlMs = Math.max(0, opts.ttl_seconds ?? opts.ttlSeconds ?? 30) * 1000
  const max = opts.max_entries ?? opts.maxEntries ?? 10_000
  const now = opts.now ?? Date.now
  const entries = new Map<string, { set: PermissionSet; until: number }>()
  return {
    async read(key: string, load: () => Promise<PermissionSet>): Promise<PermissionSet> {
      const hit = entries.get(key)
      if (hit && hit.until > now()) return hit.set
      const set = await load()
      if (ttlMs > 0) {
        if (entries.size >= max) entries.clear()
        entries.set(key, { set, until: now() + ttlMs })
      }
      return set
    },
    /** Drop one principal's answer (after the app itself changed their role), or all of them. */
    forget(key?: string): void {
      if (key === undefined) entries.clear()
      else entries.delete(key)
    },
  }
}

/** Factory used by the SDK capability registry. */
export function createOrgClient(opts: OrgClientOptions): OrgClient {
  return new OrgClient(opts)
}

export type { ScopeKind as Kind }
