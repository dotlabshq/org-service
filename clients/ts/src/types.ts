// Scope-model domain types. Foldbase-native: read-model row shapes (snake_case,
// as stored) and REST DTOs (camelCase, as the API + CLI consume them).

import type { AgentPolicy, AgentState, Role, ScopeKind } from './events.js'
export type { AgentPolicy, AgentState, Role, ScopeKind } from './events.js'
export { AGENT_POLICIES, AGENT_STATES, ROLES, SCOPE_KINDS } from './events.js'

// ── read-model rows (snake_case — foldbase read_<name> tables) ────────────────

export interface OrgRow {
  id: string
  name: string
  slug: string
  short_id: string
  metadata: string // JSON string
  /** Absent or null on an organization that never chose: `open`. */
  agent_policy?: AgentPolicy | null
  created_at: number
  updated_at: number
}

export interface AgentStandingRow {
  id: string
  org_id: string
  agent_id: string
  actor: string
  owner_id: string
  state: 'seen' | 'pending' | 'approved' | 'suspended'
  /** First seen. */
  created_at: number
  decided_at?: number | null
  updated_at: number
}

export interface MemberAgentsRow {
  id: string
  org_id: string
  user_id: string
  created_at: number
  updated_at: number
}

export interface ScopeRow {
  id: string
  org_id: string
  kind: ScopeKind
  parent_id: string
  name: string
  slug: string
  short_id: string
  is_default: boolean
  created_at: number
  updated_at: number
}

export interface MemberRow {
  id: string
  org_id: string
  user_id: string
  role: Role
  created_at: number
  updated_at: number
}

export interface InvitationRow {
  id: string
  org_id: string
  email: string
  role: Role
  invited_by: string
  created_at: number
  updated_at: number
}

export interface AppRow {
  id: string
  name: string
  origin: string
  created_at: number
  updated_at: number
}

export interface AppPolicyRow {
  id: string
  app: string
  action: string
  min_role: Role
  /** Null on a row written before 0.12 (PolicySet): read as `write`, anyone, no service. */
  access?: string | null
  requires?: string | null
  services?: string | null
  /** Null on a row written before 0.13: no kind is refused. Comma-separated `agent`, `machine`. */
  deny_kinds?: string | null
  created_at: number
  updated_at: number
}

export interface AuthzDenialRow {
  id: string
  app: string
  action: string
  scope_id: string
  org_id: string
  reason: string
  kind: 'human' | 'agent' | 'machine' | 'service'
  actor: string
  actor_id: string
  on_behalf_of: string | null
  via: string
  credential_id: string | null
  request_id: string
  created_at: number
  updated_at: number
}

// ── REST DTOs (camelCase — API responses + CLI input) ─────────────────────────

export interface Organization {
  id: string
  short_id: string
  slug: string
  name: string
  metadata: Record<string, unknown>
  created_at: number
  updated_at: number
  /** The caller's own role; present on listings, absent on a plain read. */
  role?: Role
}

export interface Scope {
  id: string
  org_id: string
  parent_id: string
  kind: ScopeKind
  short_id: string
  slug: string
  name: string
  is_default: boolean
  created_at: number
  updated_at: number
}

// Backwards-friendly aliases — a scope of each kind is still a Workspace /
// Project / Environment to callers, just backed by one aggregate.
export type Workspace = Scope
export type Project = Scope
export type Environment = Scope

export interface Membership {
  id: string
  org_id: string
  user_id: string
  role: Role
  created_at: number
  updated_at: number
  /**
   * Who the member is, joined from iam-service when a realm has one. Absent
   * means the realm runs without iam, or iam does not know this id (a deleted
   * account) — never that the person has no email.
   */
  email?: string
  name?: string
}

export interface Invitation {
  id: string
  org_id: string
  email: string
  role: Role
  /** The inviter's user id. Readable forms below, when iam can supply them. */
  invited_by: string
  invited_by_email?: string
  invited_by_name?: string
  created_at: number
  updated_at: number
  // Enriched on the invitee-facing list (`GET /invitations`) so a client can
  // show which org an invite is for without a second lookup.
  org_slug?: string
  org_name?: string
}

// ── PDP (app registry + access decisions) ─────────────────────────────────────

export interface RegisteredApp {
  id: string
  name: string
  origin: string
  created_at: number
  updated_at: number
}

/** Whether an action only looks, or changes something. What a credential's scope is matched against. */
export type Access = 'read' | 'write'

/**
 * A limit on the *kind of credential*, whatever the role:
 * `person` — a person's own credential (their session or their personal token),
 * never an organization's key; `session` — a person who signed in, never any
 * token (so a leaked token cannot, say, mint more tokens).
 */
export type Requires = 'person' | 'session'

/** What one action asks for. */
export interface ActionSpec {
  /** The least role that may do it. Built-in roles are ordered: viewer < member < admin < owner. */
  min_role: Role
  /** Default `write`. A credential scoped to `read` cannot do a `write` action. */
  access?: Access
  requires?: Requires
  /**
   * Service identities that may do this as themselves, with no person
   * involved (a webhook, a scheduled job). Empty by default: a service gets
   * nothing it was not named for.
   */
  services?: string[]
  /**
   * Kinds of principal this action refuses whatever the role (reason
   * `kind_not_allowed`): `agent` (an agent working for a person) and/or
   * `machine` (an organization's key). Absent: none is refused.
   */
  deny_kinds?: DenyKind[]
}

export type DenyKind = 'agent' | 'machine'

export interface AppPolicy {
  id: string
  app: string
  action: string
  min_role: Role
  access: Access
  requires?: Requires
  services: string[]
  /** Absent when the action refuses no kind. */
  deny_kinds?: DenyKind[]
  created_at: number
  updated_at: number
}

/**
 * An app's manifest: every action it has and what each asks for. `"admin"` is
 * short for `{ min_role: "admin" }`. Registering makes org-service's record of
 * the app equal to this — changed actions are updated, missing ones removed.
 */
export interface AppManifest {
  name: string
  origin: string
  actions: Record<string, Role | ActionSpec>
}

/**
 * What the caller is holding, as the service that verified it knows it. Only a
 * service may state this; from a person's own token the credential is their
 * session.
 */
export interface Credential {
  /** `session`: a signed-in person. `token`: a person's API token. `org_key`: an organization's key, no person. */
  kind: 'session' | 'token' | 'org_key'
  /** What a token or key is limited to. Absent: no limit beyond the role. */
  scopes?: Access[]
  /** For `org_key` only: the role the key acts with. */
  role?: Role
}

/**
 * Everything one principal may do in one app at one organization — the answer
 * a service fetches once and keeps briefly, then tests with `can()`
 * (`@baseworks/core/permissions`). org-service evaluated it; holding it is not
 * deciding.
 */
export interface PermissionSet {
  app: string
  /** The organization the answer is for (the resolved id). */
  scope_id: string
  /** The role that produced it: a member's role, a key's, `service`, or `none`. */
  role: Role | 'none' | 'service'
  permissions: string[]
  /** 0.17: why `role` is `none` for an agent that is a member's: `agent_pending_approval` or `agent_suspended`. */
  reason?: AgentRefusal
}

/** Why an agent of a member is not allowed here: it waits for approval, or it was suspended in this organization. */
export type AgentRefusal = 'agent_pending_approval' | 'agent_suspended'

/** An agent's standing in one organization, as the Agents tab shows it. */
export interface AgentStanding {
  agent_id: string
  /** `agent:software@basri`. */
  actor: string
  /** The person it works for. */
  owner_id: string
  owner_email?: string
  owner_name?: string
  /** What it is now: `pending` when the current policy would not let it work yet. */
  state: AgentState
  first_seen_at: number
  /** The latest this process saw; this service does not write an event per call, so after a restart it is the first sight until the agent is asked about again. */
  last_seen_at: number
  /** Under policy `member`: this agent works because its owner's agents are allowed. */
  member_allowed: boolean
}

/** An agent's standing as the directory and resolve say it: `none` for an agent this organization has not seen. */
export type DirectoryStanding = 'none' | 'seen' | 'pending' | 'approved' | 'suspended'

/** One agent of one of the organization's members. */
export interface DirectoryAgent {
  agent_id: string
  name: string
  /** `agent:software@basri`. */
  actor: string
  owner_id: string
  /** `role`: made by naming it (`as: software`); `client`: the agent of a connection. */
  kind: 'role' | 'client'
  standing: DirectoryStanding
}

export interface DirectoryMember {
  user_id: string
  role: Role
  email?: string
  name?: string
  handle?: string
}

/** An organization's people and their agents, for its members (0.17.1). */
export interface Directory {
  members: DirectoryMember[]
  agents: DirectoryAgent[]
}

/**
 * One answer of `POST /members/resolve`, in the order asked. `agent`: an agent of one of
 * this organization's members. `unborn`: the handle is a member's and the name is valid,
 * but the agent does not exist yet (it is created at its first use): `owner_id` and the
 * `actor` it will have.
 */
export type MemberRef =
  | { ref: string; result: 'member'; member: ResolvedMember }
  | { ref: string; result: 'agent'; agent: DirectoryAgent }
  | { ref: string; result: 'unborn'; unborn: { name: string; owner_id: string; actor: string } }
  | { ref: string; result: 'ambiguous'; candidates: Array<ResolvedMember | DirectoryAgent> }
  /** `agent_removed`: a member's agent by that name existed and was removed; first use will not create it again. */
  | { ref: string; result: 'none'; reason?: 'agent_removed' }

export interface ResolvedMember {
  user_id: string
  role: Role
  email?: string
  name?: string
}

/** The effective role a user holds at a scope (org role, inherited downward). */
export interface EffectiveRole {
  role: Role | 'none'
  /** The scope that produced the role — the root org in v1. */
  via?: { scope_id: string; scope_kind: 'org' }
  /** 0.17: the role is `none` because this agent of a member is not allowed here. */
  reason?: AgentRefusal
}

/** The PDP verdict for one `check`. */
export interface CheckResult {
  allowed: boolean
  role: Role | 'none' | 'service'
  /** What the action asks for, as the app declared it. Absent with `no_policy`. */
  min_role?: Role
  /**
   * Why not. `no_policy`: the app declared nothing for this action (or
   * registered no manifest), so nobody may do it. `insufficient_role`: it is
   * declared, and this person's role is below it. `insufficient_scope`: the
   * credential is limited to reading and this writes. `person_only` /
   * `session_only`: the action is closed to this kind of credential.
   * `service_not_allowed`: a service asked as itself and is not named for it.
   * `kind_not_allowed`: the action lists the kind of principal asking
   * (`deny_kinds`).
   */
  reason?: 'no_policy' | 'insufficient_role' | 'insufficient_scope' | 'person_only' | 'session_only' | 'service_not_allowed' | 'kind_not_allowed' | AgentRefusal
}

/** One refused `POST /authz/check`, as an organization's admin reads it. */
export type AuthzDenial = AuthzDenialRow
