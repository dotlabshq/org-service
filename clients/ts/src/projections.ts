import { defineProjection, type PolicyDef } from '@baseworks/foldbase'
import { OrgEvents, ScopeEvents, MembershipEvents, InvitationEvents, AppEvents, AppPolicyEvents, AuthzDenialEvents, AgentStandingEvents, MemberAgentsEvents } from './events.js'

/**
 * Read-model definitions the service registers on boot (idempotent, like
 * migrations). Columns are inferred from the event field types. Archive events
 * delete the row — the events remain the durable audit trail (ADR 0001).
 *
 * `updated_at` is part of foldbase's read-model spine (server-maintained), so
 * it is never declared here. Only `created_at` is our own column.
 *
 * The service is the authorization layer (it does the membership join in-app),
 * so policies are permissive for the service's own `admin` identity; end-user
 * scoping is enforced in the route handlers, not in foldbase row policies.
 */

export const readOrgs = defineProjection('orgs', OrgEvents, (on) => ({
  OrgCreated: on.OrgCreated.upsert((e) => ({
    name: e.name,
    slug: e.slug,
    short_id: e.short_id,
    metadata: e.metadata,
    created_at: e.at,
  })),
  OrgUpdated: on.OrgUpdated.upsert((e) => ({
    name: e.name,
    slug: e.slug,
    metadata: e.metadata,
  })),
  OrgArchived: on.OrgArchived.delete(),
  // NULL on every organization that never chose: `open`.
  AgentPolicySet: on.AgentPolicySet.upsert((e) => ({ agent_policy: e.agent_policy })),
}))

export const readScopes = defineProjection('scopes', ScopeEvents, (on) => ({
  ScopeCreated: on.ScopeCreated.upsert((e) => ({
    org_id: e.org_id,
    kind: e.kind,
    parent_id: e.parent_id,
    name: e.name,
    slug: e.slug,
    short_id: e.short_id,
    is_default: e.is_default,
    created_at: e.at,
  })),
  ScopeUpdated: on.ScopeUpdated.upsert((e) => ({
    name: e.name,
    slug: e.slug,
    is_default: e.is_default,
  })),
  ScopeArchived: on.ScopeArchived.delete(),
}))

export const readOrgMembers = defineProjection('org_members', MembershipEvents, (on) => ({
  MemberAdded: on.MemberAdded.upsert((e) => ({
    org_id: e.org_id,
    user_id: e.user_id,
    role: e.role,
    created_at: e.at,
  })),
  MemberRoleChanged: on.MemberRoleChanged.upsert((e) => ({
    role: e.role,
  })),
  MemberRemoved: on.MemberRemoved.delete(),
}))

export const readOrgInvitations = defineProjection('org_invitations', InvitationEvents, (on) => ({
  InvitationCreated: on.InvitationCreated.upsert((e) => ({
    org_id: e.org_id,
    email: e.email,
    role: e.role,
    invited_by: e.invited_by,
    created_at: e.at,
  })),
  // Accepting, declining or revoking removes the pending row; the events remain
  // the audit trail, and acceptance is mirrored by a MemberAdded on the
  // membership stream.
  InvitationAccepted: on.InvitationAccepted.delete(),
  InvitationDeclined: on.InvitationDeclined.delete(),
  InvitationRevoked: on.InvitationRevoked.delete(),
}))

export const readApps = defineProjection('apps', AppEvents, (on) => ({
  AppRegistered: on.AppRegistered.upsert((e) => ({
    name: e.name,
    origin: e.origin,
    created_at: e.at,
  })),
  AppOriginChanged: on.AppOriginChanged.upsert((e) => ({
    origin: e.origin,
  })),
}))

export const readAppPolicies = defineProjection('app_policies', AppPolicyEvents, (on) => ({
  PolicySet: on.PolicySet.upsert((e) => ({
    app: e.app,
    action: e.action,
    min_role: e.min_role,
    created_at: e.at,
  })),
  PolicyDeclared: on.PolicyDeclared.upsert((e) => ({
    app: e.app,
    action: e.action,
    min_role: e.min_role,
    access: e.access,
    requires: e.requires,
    services: e.services,
    // NULL on every policy declared before 0.13: no kind is refused.
    deny_kinds: e.deny_kinds as string | null,
    created_at: e.at,
  })),
  PolicyRemoved: on.PolicyRemoved.delete(),
}))

/** Refused `/authz/check` decisions, one row each. */
export const readAuthzDenials = defineProjection('authz_denials', AuthzDenialEvents, (on) => ({
  DecisionRefused: on.DecisionRefused.upsert((e) => ({
    app: e.app,
    action: e.action,
    scope_id: e.scope_id,
    org_id: e.org_id,
    reason: e.reason,
    kind: e.kind,
    actor: e.actor,
    actor_id: e.actor_id,
    on_behalf_of: e.on_behalf_of,
    via: e.via,
    credential_id: e.credential_id,
    request_id: e.request_id,
    created_at: e.at,
  })),
}))

/** An agent's standing, one row per (organization, agent). */
export const readAgentStanding = defineProjection('agent_standing', AgentStandingEvents, (on) => ({
  AgentSeen: on.AgentSeen.upsert((e) => ({
    org_id: e.org_id,
    agent_id: e.agent_id,
    actor: e.actor,
    owner_id: e.owner_id,
    state: e.state,
    created_at: e.at,
  })),
  AgentApproved: on.AgentApproved.upsert((e) => ({ state: e.state, decided_at: e.at })),
  AgentSuspended: on.AgentSuspended.upsert((e) => ({ state: e.state, decided_at: e.at })),
}))

/** The members whose agents are allowed (policy `member`). */
export const readMemberAgents = defineProjection('member_agents', MemberAgentsEvents, (on) => ({
  MemberAgentsAllowed: on.MemberAgentsAllowed.upsert((e) => ({ org_id: e.org_id, user_id: e.user_id, created_at: e.at })),
  MemberAgentsDisallowed: on.MemberAgentsDisallowed.delete(),
}))

export const PROJECTIONS = [readOrgs, readScopes, readOrgMembers, readOrgInvitations, readApps, readAppPolicies, readAuthzDenials, readAgentStanding, readMemberAgents] as const

/** Permissive policies for the service's own `admin` identity (see ADR 0001). */
export const POLICIES: PolicyDef[] = [
  { name: 'orgs', role: 'admin' },
  { name: 'scopes', role: 'admin' },
  { name: 'org_members', role: 'admin' },
  { name: 'org_invitations', role: 'admin' },
  { name: 'apps', role: 'admin' },
  { name: 'app_policies', role: 'admin' },
  { name: 'authz_denials', role: 'admin' },
  { name: 'agent_standing', role: 'admin' },
  { name: 'member_agents', role: 'admin' },
]
