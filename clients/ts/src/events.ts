import { z } from 'zod'
import { defineAggregate } from '@baseworks/foldbase'

/**
 * Event catalogs — the single source of truth for org-service payloads.
 * Shared by the service (typed emit) and tests. Three aggregates:
 *
 *   org         — the organization root (id = read-model key, NOT tenant)
 *   scope       — workspace | project | environment, keyed by `kind` + parent_id
 *   membership  — a (user, org, role) grant; one stream per membership
 *
 * All timestamps are epoch millis carried in the payload (`at`) so folds stay
 * deterministic and independent of server clocks. Payload fields are snake_case
 * (0.14); events written before are camelCase (`orgId`, `userId`, …) and stay so in
 * the log: foldbase reads a snake_case path from a camelCase payload when the
 * snake_case key is absent, so the projections fold both. `metadata` is a JSON string;
 * the service merges it before emit (ADR 0001, decision 6).
 */

export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const
export const Role = z.enum(ROLES)
export type Role = z.infer<typeof Role>

/**
 * What an organization asks of an agent before it works there (0.17).
 *
 *   open    a member's agents work with the member's authority; nothing to do (the default)
 *   member  an owner or admin allows "this member's agents" once
 *   agent   each agent is `pending` until an owner or admin approves it
 */
export const AGENT_POLICIES = ['open', 'member', 'agent'] as const
export const AgentPolicy = z.enum(AGENT_POLICIES)
export type AgentPolicy = z.infer<typeof AgentPolicy>

/** An agent's standing in one organization. `seen` and `pending` are what the policy made of it when it was first asked about. */
export const AGENT_STATES = ['seen', 'pending', 'approved', 'suspended'] as const
export const AgentState = z.enum(AGENT_STATES)
export type AgentState = z.infer<typeof AgentState>

export const SCOPE_KINDS = ['workspace', 'project', 'environment'] as const
export const ScopeKind = z.enum(SCOPE_KINDS)
export type ScopeKind = z.infer<typeof ScopeKind>

// ── org ───────────────────────────────────────────────────────────────────────

export const OrgEvents = defineAggregate('org', {
  OrgCreated: z.object({
    name: z.string().min(1),
    slug: z.string().min(1),
    short_id: z.string().min(1),
    metadata: z.string(), // JSON object, serialized
    at: z.number().int(),
  }),
  OrgUpdated: z.object({
    name: z.string().min(1),
    slug: z.string().min(1),
    metadata: z.string(),
    at: z.number().int(),
  }),
  OrgArchived: z.object({
    reason: z.string().optional(),
  }),
  // 0.17: what the organization asks of an agent. An org with no such event is `open`.
  AgentPolicySet: z.object({
    agent_policy: AgentPolicy,
    at: z.number().int(),
  }),
})

// ── scope (workspace / project / environment) ─────────────────────────────────

export const ScopeEvents = defineAggregate('scope', {
  ScopeCreated: z.object({
    org_id: z.string().min(1),
    kind: ScopeKind,
    parent_id: z.string().min(1), // workspace→org_id, project→wsId, environment→projId
    name: z.string().min(1),
    slug: z.string().min(1),
    short_id: z.string().min(1),
    is_default: z.boolean(),
    at: z.number().int(),
  }),
  ScopeUpdated: z.object({
    name: z.string().min(1),
    slug: z.string().min(1),
    is_default: z.boolean(),
    at: z.number().int(),
  }),
  ScopeArchived: z.object({
    reason: z.string().optional(),
  }),
})

// ── membership ────────────────────────────────────────────────────────────────

export const MembershipEvents = defineAggregate('membership', {
  MemberAdded: z.object({
    org_id: z.string().min(1),
    user_id: z.string().min(1),
    role: Role,
    at: z.number().int(),
  }),
  MemberRoleChanged: z.object({
    role: Role,
    at: z.number().int(),
  }),
  // `reason` (0.15): `account_removed` when the person removed their account.
  MemberRemoved: z.object({ reason: z.string().min(1).optional() }),
})

// ── invitation ──────────────────────────────────────────────────────────────
//
// A pending grant addressed to an *email* rather than a user id — the piece the
// membership model can't express, since `MemberAdded` needs a concrete user_id up
// front. An owner/admin creates one; the invitee resolves it on their next login
// (email is matched against the token's `email` claim) and `InvitationAccepted`
// materializes a `MemberAdded`. One stream per invitation; the row is deleted on
// accept, decline or revoke (the event log stays the audit trail, like
// memberships).

export const InvitationEvents = defineAggregate('invitation', {
  InvitationCreated: z.object({
    org_id: z.string().min(1),
    email: z.string().min(1), // normalized (lowercased, trimmed) by the service
    role: Role,
    invited_by: z.string().min(1),
    at: z.number().int(),
  }),
  InvitationAccepted: z.object({
    user_id: z.string().min(1),
    at: z.number().int(),
  }),
  /**
   * The invitee said no. Separate from `InvitationRevoked` on purpose: both
   * remove the pending row, but one is the organisation withdrawing an offer
   * and the other is the person refusing it. The log is the audit trail, and
   * collapsing the two would lose which of them happened.
   */
  InvitationDeclined: z.object({
    user_id: z.string().min(1),
    at: z.number().int(),
  }),
  // `reason` (0.15): `account_removed` when the invitee removed their account.
  InvitationRevoked: z.object({ reason: z.string().min(1).optional() }),
})

// ── app registry + policy (the PDP) ───────────────────────────────────────────
//
// The PDP answers "may this principal do action A at scope S?". An app
// registers a manifest at boot: every action it has, and what the action asks
// for — a least role, whether it reads or writes, whether only a person (or
// only a signed-in session) may do it, and which services may. Deny-by-default
// until an action is declared. Roles resolve over org membership, inherited
// downward to every sub-scope (v1: no per-sub-scope grants — those extend the
// membership model later if needed).

export const AppEvents = defineAggregate('app', {
  AppRegistered: z.object({
    name: z.string().min(1),
    origin: z.string().min(1),
    at: z.number().int(),
  }),
  AppOriginChanged: z.object({
    origin: z.string().min(1),
    at: z.number().int(),
  }),
})

export const AppPolicyEvents = defineAggregate('app_policy', {
  // Set (or override) the minimum role for one app action. One stream per
  // (app, action); re-setting emits again to the same stream.
  PolicySet: z.object({
    app: z.string().min(1),
    action: z.string().min(1),
    min_role: Role,
    at: z.number().int(),
  }),
  // An action as the app's manifest declares it (org-service 0.12). Replaces
  // PolicySet for registration: it carries the whole of what the action asks
  // for, and re-registering emits it again whenever the app changed its mind.
  // Scalars only, because a projection column is one: `requires` is '' for
  // "anyone", `services` is a comma-separated list of service identities.
  PolicyDeclared: z.object({
    app: z.string().min(1),
    action: z.string().min(1),
    min_role: Role,
    access: z.enum(['read', 'write']),
    requires: z.enum(['', 'person', 'session']),
    services: z.string(),
    // Kinds of principal the action refuses (org-service 0.13): a comma-separated
    // subset of `agent`, `machine`. Absent on every event written before.
    deny_kinds: z.string().optional(),
    at: z.number().int(),
  }),
  // The app no longer has this action: it left the manifest.
  PolicyRemoved: z.object({ at: z.number().int() }),
})

// ── refused decisions (org-service 0.13) ──────────────────────────────────────

/**
 * One stream per refused `POST /authz/check`: who asked, for whom, through
 * what, and why not. Written by org-service as it answers, so "who tried to do
 * this and was refused" can be read afterwards. Ids and kinds are the ones
 * workspace ADR 0004 §6 names.
 */
export const AuthzDenialEvents = defineAggregate('authz_denial', {
  DecisionRefused: z.object({
    app: z.string().min(1),
    action: z.string().min(1),
    /** The scope as it was asked about (id, slug or short id). */
    scope_id: z.string().min(1),
    /** The organization it resolved to. */
    org_id: z.string().min(1),
    reason: z.string().min(1),
    kind: z.enum(['human', 'agent', 'machine', 'service']),
    actor: z.string().min(1),
    actor_id: z.string(),
    on_behalf_of: z.string().nullable(),
    via: z.string().min(1),
    credential_id: z.string().nullable(),
    request_id: z.string(),
    at: z.number().int(),
  }),
})

// ── agents' standing in an organization (org-service 0.17) ───────────────────

/**
 * One stream per (organization, agent), its id derived from the two, so the
 * first sight can be written once and a second writer is refused by the
 * version check. `agent_id` is the agent's iam id; for the connection behind
 * an `act` claim, whose id the token does not carry, it is the actor string.
 * Written the first time org-service is asked about the agent, never per call.
 */
export const AgentStandingEvents = defineAggregate('agent_standing', {
  AgentSeen: z.object({
    org_id: z.string().min(1),
    agent_id: z.string().min(1),
    /** `agent:software@basri`, as the token said it. */
    actor: z.string().min(1),
    /** The person the agent works for. */
    owner_id: z.string(),
    /** What the policy made of it then: `pending` when approval was needed. */
    /** `approved` when the policy asks for approval and its owner is an owner or admin of the organization at that moment. */
    state: z.enum(['seen', 'pending', 'approved']),
    at: z.number().int(),
  }),
  AgentApproved: z.object({ state: z.literal('approved'), at: z.number().int() }),
  AgentSuspended: z.object({ state: z.literal('suspended'), at: z.number().int() }),
})

/** Under policy `member`: this member's agents are allowed. One stream per (organization, member). */
export const MemberAgentsEvents = defineAggregate('member_agents', {
  MemberAgentsAllowed: z.object({
    org_id: z.string().min(1),
    user_id: z.string().min(1),
    at: z.number().int(),
  }),
  MemberAgentsDisallowed: z.object({ at: z.number().int() }),
})
