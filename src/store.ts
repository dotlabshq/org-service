import { createHash } from 'node:crypto'
import { FoldBaseError, type FoldBase } from '@baseworks/foldbase'
import { serviceAudit, type EmitAudit } from '@baseworks/auth/principal'
import { OrgEvents, ScopeEvents, MembershipEvents, InvitationEvents, AppEvents, AppPolicyEvents, AuthzDenialEvents, AgentStandingEvents, MemberAgentsEvents } from '@baseworks/org/events'
import type {
  Organization,
  Scope,
  Membership,
  Role,
  ScopeKind,
  OrgRow,
  ScopeRow,
  MemberRow,
  Invitation,
  InvitationRow,
  AppRow,
  AppPolicyRow,
  RegisteredApp,
  AppPolicy,
  AppManifest,
  EffectiveRole,
  CheckResult,
  Credential,
  PermissionSet,
  AuthzDenialRow,
  AuthzDenial,
  DenyKind,
  AgentPolicy,
  AgentRefusal,
  AgentStanding,
  AgentStandingRow,
  MemberAgentsRow,
} from '@baseworks/org'
import { generateShortId, generateSlug } from '@baseworks/core'

/**
 * Who a decision is about.
 *
 *  · a **person**, with what they are holding: their session or one of their
 *    own tokens;
 *  · a **key** that belongs to an organization and stands in for no person,
 *    acting with the role its issuer gave it;
 *  · a **service** acting as itself, with nobody behind the request.
 *
 * The route builds this from the caller's token and, for a service caller,
 * from what it says about the credential it verified. Nothing below trusts a
 * person's word about their own credential.
 */
export type Principal =
  | { kind: 'person'; user_id: string; credential: Credential; bound?: string; who?: Actor }
  | { kind: 'key'; credential: Credential; bound?: string; who?: Actor }
  | { kind: 'service'; identity: string; who?: Actor }

/**
 * Who is acting, as the token says it (workspace ADR 0004): what a refused
 * decision records, and what `deny_kinds` is matched against. A `person`
 * principal with `user_id: ''` is nobody: an agent with no person behind it, or
 * a machine without an organization or a role. It is answered as a
 * non-member.
 */
export interface Actor {
  kind: 'human' | 'agent' | 'machine' | 'service'
  actor: string
  actor_id: string
  on_behalf_of?: string
  via: string
  credential_id?: string
  /** The connection the agent works through, when the token says so (see `lib/act.ts`). */
  act?: { id: string; actor: string }
}

/** An agent as an organization knows it: its id (or, for a connection behind `act`, its actor), what it is called, and whose it is. */
export interface AgentRef {
  agent_id: string
  actor: string
  owner_id: string
  act?: { id: string; actor: string }
}

/** The agent behind a decision, when it is one that works for a person. */
export function agentOf(who: Principal): AgentRef | undefined {
  if (who.kind !== 'person' || who.who?.kind !== 'agent' || !who.user_id) return undefined
  return { agent_id: who.who.actor_id, actor: who.who.actor, owner_id: who.user_id, ...(who.who.act ? { act: who.who.act } : {}) }
}

/** A stream id that is the same for the same parts, shaped like the UUID foldbase wants. */
function derivedId(...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\u0000')).digest()
  h[6] = (h[6]! & 0x0f) | 0x50
  h[8] = (h[8]! & 0x3f) | 0x80
  const x = h.subarray(0, 16).toString('hex')
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`
}

/** The kind `deny_kinds` is about; a person who is not an agent is not listed in it. */
function denyKindOf(who: Principal): DenyKind | null {
  if (who.kind === 'key') return 'machine'
  if (who.kind === 'person' && who.who?.kind === 'agent') return 'agent'
  if (who.kind === 'person' && who.who?.kind === 'machine') return 'machine'
  return null
}

/**
 * The org domain, expressed over foldbase. This is the owning-app logic
 * (foldbase rule 2 keeps it out of folds): it composes the "joins" foldbase's
 * single-model query cannot, enforces kind ordering + slug uniqueness, and
 * turns deletes into subtree archives. Read as admin (the service is the authz
 * layer); write via typed catalogs.
 */

const PARENT_KIND: Record<ScopeKind, ScopeKind | 'organization'> = {
  workspace: 'organization',
  project: 'workspace',
  environment: 'project',
}
const CHILD_KIND: Partial<Record<ScopeKind, ScopeKind>> = {
  workspace: 'project',
  project: 'environment',
}

/** Role rank for highest-wins / at-least comparisons (the PDP). */
const RANK: Record<Role | 'none', number> = { none: 0, viewer: 1, member: 2, admin: 3, owner: 4 }
export function roleAtLeast(role: Role | 'none', min: Role): boolean {
  return RANK[role] >= RANK[min]
}

/**
 * Who caused a write, and the request it belongs to: `auditOf(c, { org_id })`
 * from `@baseworks/auth/hono` in a route, `serviceAudit('org-service')` where
 * no request is behind it. Every store function that writes takes one; none
 * invents an actor (workspace ADR 0004 §6).
 */
export type Audit = EmitAudit

/** The audit of the request a decision is made for, once the organization it resolved to is known (an agent's first sight is written with it). */
export type AuditFor = (org_id: string) => Audit

/** How an invitation's address is kept and compared. */
export const normaliseEmail = (email: string): string => email.trim().toLowerCase()

export class StoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'StoreError'
  }
}

// Bodies use the same names as the rows (ADR-043), so these no longer rename
// anything. What is left is the work that is genuinely storage-shaped: metadata
// arrives as a JSON string, and `is_default` as whatever the driver gives back.
// A field added to a projection now reaches the body on its own instead of
// waiting to be remembered here.

// `agent_policy` stays out of the organization's body: it is read and set on `/orgs/:ref/agents` and `/orgs/:ref/agent-policy`.
const toOrg = (r: OrgRow): Organization => {
  const { agent_policy: _policy, ...rest } = r
  return { ...rest, metadata: parseMeta(r.metadata) }
}

const policyOfRow = (r: { agent_policy?: string | null } | undefined): AgentPolicy => (r?.agent_policy === 'member' || r?.agent_policy === 'agent' ? r.agent_policy : 'open')

const toScope = (r: ScopeRow): Scope => ({ ...r, is_default: !!r.is_default })

const toInvitation = (r: InvitationRow): Invitation => ({ ...r })

const toMember = (r: MemberRow): Membership => ({ ...r })

function parseMeta(s: string | null | undefined): Record<string, unknown> {
  if (!s) return {}
  try {
    return JSON.parse(s) as Record<string, unknown>
  } catch {
    return {}
  }
}

export type Store = ReturnType<typeof createStore>

/** The kinds a stored `deny_kinds` string names; anything else in it is ignored. */
function denyKindsOf(v: string | null | undefined): DenyKind[] {
  return [...new Set((v ?? '').split(',').map((k) => k.trim()))].filter((k): k is DenyKind => k === 'agent' || k === 'machine').sort()
}

export function createStore(fb: FoldBase) {
  // Reads run as the service's own admin identity; the handlers do end-user authz.
  const q = fb.withAuth({ uid: 'org-service', role: 'admin' })
  const orgs = fb.catalog(OrgEvents)
  const scopes = fb.catalog(ScopeEvents)
  const members = fb.catalog(MembershipEvents)
  const invitations = fb.catalog(InvitationEvents)
  const apps = fb.catalog(AppEvents)
  const policies = fb.catalog(AppPolicyEvents)
  const denials = fb.catalog(AuthzDenialEvents)
  const standings = fb.catalog(AgentStandingEvents)
  const allowances = fb.catalog(MemberAgentsEvents)

  async function version(streamId: string): Promise<number> {
    return (await fb.streamVersion(streamId)).version
  }

  // ── organizations ──────────────────────────────────────────────────────────

  /**
   * Bir org'a üç yoldan da erişilebilir: slug, short_id ve id. Kimliği tutan
   * çağıranın (ör. bir kapı servisi) slug'ı ayrıca taşımak zorunda kalmaması
   * için birincil anahtar da bir ref sayılır.
   */
  async function orgRowByRef(ref: string): Promise<OrgRow | null> {
    const bySlug = await q.query<OrgRow>('orgs', { where: { slug: { eq: ref } }, limit: 1 })
    if (bySlug.rows[0]) return bySlug.rows[0]
    const byShort = await q.query<OrgRow>('orgs', { where: { short_id: { eq: ref } }, limit: 1 })
    if (byShort.rows[0]) return byShort.rows[0]
    const byId = await q.query<OrgRow>('orgs', { where: { id: { eq: ref } }, limit: 1 })
    return byId.rows[0] ?? null
  }

  async function listOrgsForUser(userId: string): Promise<(Organization & { role: Role })[]> {
    const mem = await q.query<MemberRow>('org_members', { where: { user_id: { eq: userId } } })
    if (!mem.rows.length) return []
    // Aynı sorgudan gelen üyelik satırları rolü zaten taşıyor — ayrıca sorgulamaya gerek yok.
    const roleByOrg = new Map(mem.rows.map((m) => [m.org_id, m.role]))
    const res = await q.query<OrgRow>('orgs', { where: { id: { in: [...roleByOrg.keys()] } }, sort: ['-created_at'] })
    return res.rows.map((row) => ({ ...toOrg(row), role: roleByOrg.get(row.id) ?? 'viewer' }))
  }

  /**
   * Tüm org'lar — üyelikten bağımsız. Platform işletmesi için: bir kaynağı
   * (ör. IP adresi) hangi org'a vereceğini seçen operatör, üyesi olmadığı
   * org'ları da görmek zorundadır. Uç servis token'ına kapalıdır (routes/orgs).
   */
  async function listAllOrgs(limit = 500): Promise<Organization[]> {
    const res = await q.query<OrgRow>('orgs', { sort: ['-created_at'], limit })
    return res.rows.map(toOrg)
  }

  async function createOrg(input: { name: string; slug?: string; owner_id: string }, audit: Audit): Promise<Organization> {
    const slug = input.slug ?? generateSlug(input.name)
    if ((await q.query<OrgRow>('orgs', { where: { slug: { eq: slug } }, limit: 1 })).rows[0]) {
      throw new StoreError(409, 'slug_taken', `Org slug '${slug}' is taken`)
    }
    const id = OrgEvents.newId()
    const now = Date.now()
    await orgs.emit(id, 0, 'OrgCreated', {
      name: input.name,
      slug,
      short_id: generateShortId(),
      metadata: '{}',
      at: now,
    }, audit)
    await addMember({ org_id: id, user_id: input.owner_id, role: 'owner' }, audit)
    await provisionDefaults({ org_id: id }, audit)
    return (await orgById(id))!
  }

  async function getOrg(ref: string): Promise<Organization | null> {
    const row = await orgRowByRef(ref)
    return row ? toOrg(row) : null
  }

  async function orgById(id: string): Promise<Organization | null> {
    const res = await q.query<OrgRow>('orgs', { where: { id: { eq: id } }, limit: 1 })
    return res.rows[0] ? toOrg(res.rows[0]) : null
  }

  async function updateOrg(orgId: string, patch: { name?: string; slug?: string; metadata?: Record<string, unknown> }, audit: Audit): Promise<Organization> {
    const row = await q.query<OrgRow>('orgs', { where: { id: { eq: orgId } }, limit: 1 })
    const cur = row.rows[0]
    if (!cur) throw new StoreError(404, 'not_found')
    const slug = patch.slug ?? cur.slug
    if (patch.slug && patch.slug !== cur.slug) {
      // A slug is not a display name: hostnames, URLs and bookmarks are derived
      // from it downstream — zone9 builds `<slug>.zone9.run` — and renaming it
      // breaks all of them silently, in another system, with nothing here to
      // show for it. Refused unless a realm explicitly takes that on.
      if (process.env['ORG_ALLOW_SLUG_CHANGE'] !== 'true') {
        throw new StoreError(
          409,
          'slug_immutable',
          'Org slug cannot be changed; names derived from it (hostnames, URLs) would break. ' +
            'Set ORG_ALLOW_SLUG_CHANGE=true only if nothing in this realm derives names from slugs.',
        )
      }
      if ((await q.query<OrgRow>('orgs', { where: { slug: { eq: patch.slug } }, limit: 1 })).rows[0]) {
        throw new StoreError(409, 'slug_taken', `Org slug '${patch.slug}' is taken`)
      }
    }
    const metadata = patch.metadata ? JSON.stringify(patch.metadata) : cur.metadata
    await orgs.emit(orgId, await version(orgId), 'OrgUpdated', {
      name: patch.name ?? cur.name,
      slug,
      metadata,
      at: Date.now(),
    }, audit)
    return (await orgById(orgId))!
  }

  async function setOrgMetadata(orgId: string, changes: Record<string, unknown>, remove: string[], audit: Audit): Promise<void> {
    const row = await q.query<OrgRow>('orgs', { where: { id: { eq: orgId } }, limit: 1 })
    const cur = row.rows[0]
    if (!cur) throw new StoreError(404, 'not_found')
    const meta = parseMeta(cur.metadata)
    for (const [k, v] of Object.entries(changes)) meta[k] = v
    for (const k of remove) delete meta[k]
    await orgs.emit(orgId, await version(orgId), 'OrgUpdated', {
      name: cur.name,
      slug: cur.slug,
      metadata: JSON.stringify(meta),
      at: Date.now(),
    }, audit)
  }

  /** Archive the org and its whole scope subtree + memberships. Events persist. */
  async function archiveOrg(orgId: string, audit: Audit): Promise<void> {
    const wss = await q.query<ScopeRow>('scopes', { where: { parent_id: { eq: orgId }, kind: { eq: 'workspace' } } })
    for (const ws of wss.rows) await archiveScope(ws.id, audit)
    const mem = await q.query<MemberRow>('org_members', { where: { org_id: { eq: orgId } } })
    for (const m of mem.rows) await members.emit(m.id, await version(m.id), 'MemberRemoved', {}, audit)
    await orgs.emit(orgId, await version(orgId), 'OrgArchived', {}, audit)
  }

  // ── memberships ────────────────────────────────────────────────────────────

  async function roleOf(orgId: string, userId: string): Promise<Role | null> {
    const res = await q.query<MemberRow>('org_members', { where: { org_id: { eq: orgId }, user_id: { eq: userId } }, limit: 1 })
    return res.rows[0]?.role ?? null
  }

  async function listMembers(orgId: string): Promise<Membership[]> {
    const res = await q.query<MemberRow>('org_members', { where: { org_id: { eq: orgId } }, sort: ['created_at'] })
    return res.rows.map(toMember)
  }

  /**
   * An organisation must never be left with nobody who can administer it.
   *
   * Owner is the only role that can hand out owner, so the last one leaving or
   * being demoted would lock the org: the remaining members could not invite,
   * could not promote, and could not delete it. The check is here rather than in
   * the routes because every path that could do it goes through this file —
   * removing a member, changing a role, and `addMember`, which quietly changes
   * the role of someone who is already in.
   */
  async function refuseIfLastOwner(orgId: string, userId: string, nextRole: Role | null): Promise<void> {
    if (nextRole === 'owner') return
    const current = await roleOf(orgId, userId)
    if (current !== 'owner') return
    const owners = await q.query<MemberRow>('org_members', { where: { org_id: { eq: orgId }, role: { eq: 'owner' } } })
    if (owners.rows.length <= 1) throw new StoreError(409, 'last_owner')
  }

  async function changeMemberRole(orgId: string, userId: string, role: Role, audit: Audit): Promise<Membership> {
    const res = await q.query<MemberRow>('org_members', { where: { org_id: { eq: orgId }, user_id: { eq: userId } }, limit: 1 })
    const row = res.rows[0]
    // Not a member: 404 rather than creating one. Adding somebody is `addMember`,
    // a different decision with a different endpoint.
    if (!row) throw new StoreError(404, 'not_found')
    await refuseIfLastOwner(orgId, userId, role)
    const now = Date.now()
    await members.emit(row.id, await version(row.id), 'MemberRoleChanged', { role, at: now }, audit)
    return toMember({ ...row, role, updated_at: now })
  }

  async function addMember(input: { org_id: string; user_id: string; role: Role }, audit: Audit): Promise<Membership> {
    const existing = await q.query<MemberRow>('org_members', { where: { org_id: { eq: input.org_id }, user_id: { eq: input.user_id } }, limit: 1 })
    const now = Date.now()
    if (existing.rows[0]) {
      await refuseIfLastOwner(input.org_id, input.user_id, input.role)
      const id = existing.rows[0].id
      await members.emit(id, await version(id), 'MemberRoleChanged', { role: input.role, at: now }, audit)
      return toMember({ ...existing.rows[0], role: input.role, updated_at: now })
    }
    const id = MembershipEvents.newId()
    await members.emit(id, 0, 'MemberAdded', { org_id: input.org_id, user_id: input.user_id, role: input.role, at: now }, audit)
    return { id, org_id: input.org_id, user_id: input.user_id, role: input.role, created_at: now, updated_at: now }
  }

  async function removeMember(orgId: string, userId: string, audit: Audit): Promise<void> {
    const res = await q.query<MemberRow>('org_members', { where: { org_id: { eq: orgId }, user_id: { eq: userId } }, limit: 1 })
    const row = res.rows[0]
    if (!row) throw new StoreError(404, 'not_found')
    await refuseIfLastOwner(orgId, userId, null)
    await members.emit(row.id, await version(row.id), 'MemberRemoved', {}, audit)
  }

  /**
   * The organizations this person is the only owner of: the ones that would be
   * left with nobody to administer them if they went (iam asks before it
   * removes an account).
   */
  async function soleOwnerOrgs(userId: string): Promise<Array<{ id: string; slug: string }>> {
    const mine = await q.query<MemberRow>('org_members', { where: { user_id: { eq: userId }, role: { eq: 'owner' } } })
    const out: Array<{ id: string; slug: string }> = []
    for (const m of mine.rows) {
      const owners = await q.query<MemberRow>('org_members', { where: { org_id: { eq: m.org_id }, role: { eq: 'owner' } } })
      if (owners.rows.length <= 1) {
        const org = await orgById(m.org_id)
        if (org) out.push({ id: org.id, slug: org.slug })
      }
    }
    return out
  }

  /**
   * End every membership of a person who removed their account, and revoke the
   * invitations addressed to their email. Refuses, writing nothing, while they
   * are the only owner of an organization. One event per membership and per
   * invitation, each with the reason.
   */
  async function leaveAll(userId: string, email: string | null, audit: Audit): Promise<{ left: number; revoked: number }> {
    const sole = await soleOwnerOrgs(userId)
    if (sole.length) throw Object.assign(new StoreError(409, 'sole_owner', 'the person is the only owner of an organization'), { details: { orgs: sole } })
    const mine = await q.query<MemberRow>('org_members', { where: { user_id: { eq: userId } } })
    for (const m of mine.rows) await members.emit(m.id, await version(m.id), 'MemberRemoved', { reason: 'account_removed' }, audit)
    let revoked = 0
    if (email) {
      const pending = await q.query<InvitationRow>('org_invitations', { where: { email: { eq: normaliseEmail(email) } } })
      for (const row of pending.rows) {
        await invitations.emit(row.id, await version(row.id), 'InvitationRevoked', { reason: 'account_removed' }, audit)
        revoked++
      }
    }
    return { left: mine.rows.length, revoked }
  }

  // ── invitations ────────────────────────────────────────────────────────────
  //
  // An invitation is a pending intent, not a membership. Accepting one emits a
  // MemberAdded on the membership stream and deletes the pending row; the
  // invitation events stay as the audit trail of who invited whom.
  //
  // The email is normalised on the way in. Without that, `Ada@Example.com ` and
  // `ada@example.com` are two invitations for one person, and only one of them
  // is ever findable.


  async function listInvitations(orgId: string): Promise<Invitation[]> {
    const res = await q.query<InvitationRow>('org_invitations', {
      where: { org_id: { eq: orgId } },
      sort: ['-created_at'],
    })
    return res.rows.map(toInvitation)
  }

  /**
   * Invite an email, or re-point an existing pending invitation at a new role.
   *
   * Idempotent per (org, email): inviting the same person twice must not create
   * a second row that the first acceptance leaves behind as a ghost.
   */
  async function createInvitation(input: {
    org_id: string
    email: string
    role: Role
    /** The person who invites: the acting person, whatever credential they used. */
    invited_by: string
  }, audit: Audit): Promise<Invitation> {
    const email = normaliseEmail(input.email)
    const now = Date.now()

    const existing = await q.query<InvitationRow>('org_invitations', {
      where: { org_id: { eq: input.org_id }, email: { eq: email } },
      limit: 1,
    })
    if (existing.rows[0]) {
      const row = existing.rows[0]
      if (row.role === input.role) return toInvitation(row)
      // Changing the role re-issues rather than editing: the event log should
      // show both decisions, not silently overwrite the first.
      await invitations.emit(row.id, await version(row.id), 'InvitationRevoked', {}, audit)
    }

    const id = InvitationEvents.newId()
    await invitations.emit(
      id, 0, 'InvitationCreated',
      { org_id: input.org_id, email, role: input.role, invited_by: input.invited_by, at: now },
      audit,
    )
    return {
      id, org_id: input.org_id, email, role: input.role,
      invited_by: input.invited_by, created_at: now, updated_at: now,
    }
  }

  async function invitationById(id: string): Promise<InvitationRow | null> {
    const res = await q.query<InvitationRow>('org_invitations', { where: { id: { eq: id } }, limit: 1 })
    return res.rows[0] ?? null
  }

  async function revokeInvitation(orgId: string, id: string, audit: Audit): Promise<void> {
    const row = await invitationById(id)
    // Scoped to the org in the path: an id alone must not let an admin of one
    // org revoke another org's invitation.
    if (!row || row.org_id !== orgId) throw new StoreError(404, 'not_found')
    await invitations.emit(id, await version(id), 'InvitationRevoked', {}, audit)
  }

  /** Pending invitations addressed to an email, enriched with the org's name. */
  async function listInvitationsForEmail(email: string): Promise<Invitation[]> {
    const res = await q.query<InvitationRow>('org_invitations', {
      where: { email: { eq: normaliseEmail(email) } },
      sort: ['-created_at'],
    })
    return Promise.all(res.rows.map(async (row) => {
      const org = await orgById(row.org_id)
      return {
        ...toInvitation(row),
        ...(org ? { org_slug: org.slug, org_name: org.name } : {}),
      }
    }))
  }

  /**
   * Accept an invitation and become a member.
   *
   * The caller must prove the invitation is theirs by presenting the email it
   * was addressed to — the id alone is not enough, or anyone who saw an id in a
   * log could join the org.
   */
  async function acceptInvitation(id: string, userId: string, email: string, audit: Audit): Promise<Membership> {
    const row = await invitationById(id)
    if (!row || row.email !== normaliseEmail(email)) throw new StoreError(404, 'not_found')

    const member = await addMember({ org_id: row.org_id, user_id: userId, role: row.role }, audit)
    // Only after the membership is written: if this crashed first, the invitee
    // would be left with neither a membership nor an invitation to retry.
    await invitations.emit(id, await version(id), 'InvitationAccepted', { user_id: userId, at: Date.now() }, audit)
    return member
  }

  /**
   * Decline an invitation. Like accepting, the caller proves it is theirs with
   * the email it was addressed to; an id on its own is not proof of anything.
   *
   * Declining is not revoking. It leaves a different event in the log, so a
   * later question — did they say no, or did we withdraw it? — has an answer.
   */
  async function declineInvitation(id: string, userId: string, email: string, audit: Audit): Promise<void> {
    const row = await invitationById(id)
    if (!row || row.email !== normaliseEmail(email)) throw new StoreError(404, 'not_found')
    await invitations.emit(id, await version(id), 'InvitationDeclined', { user_id: userId, at: Date.now() }, audit)
  }

  // ── scopes ─────────────────────────────────────────────────────────────────

  async function listScopes(orgId: string, kind: ScopeKind, parentId: string): Promise<Scope[]> {
    const res = await q.query<ScopeRow>('scopes', {
      where: { org_id: { eq: orgId }, kind: { eq: kind }, parent_id: { eq: parentId } },
      sort: ['-created_at'],
    })
    return res.rows.map(toScope)
  }

  async function scopeByRef(orgId: string, kind: ScopeKind, parentId: string, ref: string): Promise<ScopeRow | null> {
    const bySlug = await q.query<ScopeRow>('scopes', {
      where: { org_id: { eq: orgId }, kind: { eq: kind }, parent_id: { eq: parentId }, slug: { eq: ref } },
      limit: 1,
    })
    if (bySlug.rows[0]) return bySlug.rows[0]
    const byShort = await q.query<ScopeRow>('scopes', {
      where: { org_id: { eq: orgId }, kind: { eq: kind }, parent_id: { eq: parentId }, short_id: { eq: ref } },
      limit: 1,
    })
    return byShort.rows[0] ?? null
  }

  /**
   * A short id no other scope in this org has. The space is 27^6; a collision
   * is unlikely and must still be impossible, because the short id is how a
   * scope is named from outside — on the CLI, in a URL, in a header — and two
   * scopes answering to one name would be a scope-level version of the
   * X-Org-Id bug this service exists to prevent.
   */
  async function freshShortId(orgId: string): Promise<string> {
    for (;;) {
      const candidate = generateShortId()
      const taken = await q.query<ScopeRow>('scopes', { where: { org_id: { eq: orgId }, short_id: { eq: candidate } }, limit: 1 })
      if (!taken.rows[0]) return candidate
    }
  }

  /**
   * A scope anywhere in the org, by the refs that are unique there: its short
   * id, or its id. Not by slug — two projects in different workspaces may both
   * be `main`. This is what a caller holding only `X-Flect-Scope` resolves
   * through.
   */
  async function scopeInOrgByRef(orgId: string, ref: string): Promise<ScopeRow | null> {
    const byShort = await q.query<ScopeRow>('scopes', { where: { org_id: { eq: orgId }, short_id: { eq: ref } }, limit: 1 })
    if (byShort.rows[0]) return byShort.rows[0]
    const byId = await q.query<ScopeRow>('scopes', { where: { org_id: { eq: orgId }, id: { eq: ref } }, limit: 1 })
    return byId.rows[0] ?? null
  }

  async function createScope(input: {
    org_id: string
    kind: ScopeKind
    parent_id: string
    name: string
    slug?: string
    is_default?: boolean
    provision?: boolean
  }, audit: Audit): Promise<Scope> {
    const slug = input.slug ?? generateSlug(input.name)
    const dup = await q.query<ScopeRow>('scopes', {
      where: { org_id: { eq: input.org_id }, kind: { eq: input.kind }, parent_id: { eq: input.parent_id }, slug: { eq: slug } },
      limit: 1,
    })
    if (dup.rows[0]) throw new StoreError(409, 'slug_taken', `${input.kind} slug '${slug}' is taken`)
    const id = ScopeEvents.newId()
    const now = Date.now()
    await scopes.emit(id, 0, 'ScopeCreated', {
      org_id: input.org_id,
      kind: input.kind,
      parent_id: input.parent_id,
      name: input.name,
      slug,
      short_id: await freshShortId(input.org_id),
      is_default: input.is_default ?? false,
      at: now,
    }, audit)
    const created: Scope = {
      id, org_id: input.org_id, parent_id: input.parent_id, kind: input.kind,
      short_id: '', slug, name: input.name, is_default: input.is_default ?? false,
      created_at: now, updated_at: now,
    }
    // Chain the default child (workspace→project→environment) when provisioning.
    if (input.provision) {
      const child = CHILD_KIND[input.kind]
      if (child) {
        await createScope({
          org_id: input.org_id, kind: child, parent_id: id,
          name: child === 'project' ? 'Main' : 'Production',
          slug: child === 'project' ? 'main' : 'production',
          is_default: true, provision: true,
        }, audit)
      }
    }
    const fresh = await q.query<ScopeRow>('scopes', { where: { id: { eq: id } }, limit: 1 })
    return fresh.rows[0] ? toScope(fresh.rows[0]) : created
  }

  async function updateScope(scopeId: string, patch: { name?: string; slug?: string; is_default?: boolean }, audit: Audit): Promise<Scope> {
    const res = await q.query<ScopeRow>('scopes', { where: { id: { eq: scopeId } }, limit: 1 })
    const cur = res.rows[0]
    if (!cur) throw new StoreError(404, 'not_found')
    if (patch.slug && patch.slug !== cur.slug) {
      const dup = await q.query<ScopeRow>('scopes', {
        where: { org_id: { eq: cur.org_id }, kind: { eq: cur.kind }, parent_id: { eq: cur.parent_id }, slug: { eq: patch.slug } },
        limit: 1,
      })
      if (dup.rows[0]) throw new StoreError(409, 'slug_taken', `${cur.kind} slug '${patch.slug}' is taken`)
    }
    await scopes.emit(scopeId, await version(scopeId), 'ScopeUpdated', {
      name: patch.name ?? cur.name,
      slug: patch.slug ?? cur.slug,
      is_default: patch.is_default ?? !!cur.is_default,
      at: Date.now(),
    }, audit)
    const fresh = await q.query<ScopeRow>('scopes', { where: { id: { eq: scopeId } }, limit: 1 })
    return toScope(fresh.rows[0]!)
  }

  /** Archive a scope and everything beneath it. */
  async function archiveScope(scopeId: string, audit: Audit): Promise<void> {
    const children = await q.query<ScopeRow>('scopes', { where: { parent_id: { eq: scopeId } } })
    for (const c of children.rows) await archiveScope(c.id, audit)
    await scopes.emit(scopeId, await version(scopeId), 'ScopeArchived', {}, audit)
  }

  async function provisionDefaults(input: { org_id: string }, audit: Audit): Promise<void> {
    await createScope({
      org_id: input.org_id, kind: 'workspace', parent_id: input.org_id,
      name: 'Default', slug: 'default', is_default: true, provision: true,
    }, audit)
  }

  // ── PDP: apps, policies, effective role, check ───────────────────────────────

  async function scopeRowById(id: string): Promise<ScopeRow | null> {
    const res = await q.query<ScopeRow>('scopes', { where: { id: { eq: id } }, limit: 1 })
    return res.rows[0] ?? null
  }

  /**
   * By short id alone, with no org to narrow it: what the PDP gets from a
   * caller that sends `X-Flect-Scope` and nothing else. Short ids are unique
   * within an org, not across orgs, so two matches is a real ambiguity and is
   * refused rather than resolved by luck.
   */
  async function scopeRowByShortId(shortId: string): Promise<ScopeRow | null> {
    const res = await q.query<ScopeRow>('scopes', { where: { short_id: { eq: shortId } }, limit: 2 })
    if (res.rows.length > 1) throw new StoreError(409, 'ambiguous', `scope short id ${shortId} exists in more than one org; name the org`)
    return res.rows[0] ?? null
  }

  /**
   * The role a user holds at `scopeId`. Roles live at the org (membership),
   * inherited downward: a sub-scope's effective role is the user's role at its
   * root org. `scopeId` may be an org id or a workspace/project/environment id.
   * (v1: no per-sub-scope grants — extend the membership model if needed.)
   */
  /**
   * The effective role at a scope.
   *
   * The scope may be named the way every other org endpoint accepts — id, slug
   * or short id — because `X-Org-Id` is allowed to carry any of them
   * (ADR-042 §3) and the header is where this argument comes from. Resolving
   * only ids meant a CLI that had run `use acme` was refused by every service
   * that asks the PDP, while a console sending the id was not: the same
   * membership, two answers, depending on which spelling arrived.
   */
  /** The organization a scope belongs to: an org by id, slug or short id, or any scope under one. */
  async function orgOfScope(scopeId: string): Promise<string> {
    const org = await orgRowByRef(scopeId)
    if (org) return org.id
    const scope = (await scopeRowById(scopeId)) ?? (await scopeRowByShortId(scopeId))
    if (!scope) throw new StoreError(404, 'not_found', `scope not found: ${scopeId}`)
    return scope.org_id
  }

  async function effectiveRole(userId: string, scopeId: string): Promise<EffectiveRole> {
    const orgId = await orgOfScope(scopeId)
    const role = await roleOf(orgId, userId)
    return role ? { role, via: { scope_id: orgId, scope_kind: 'org' } } : { role: 'none' }
  }

  const toApp = (r: AppRow): RegisteredApp => ({
    id: r.id, name: r.name, origin: r.origin, created_at: r.created_at, updated_at: r.updated_at,
  })
  // A row written before 0.12 has only a least role: it reads as a write that
  // anyone with the role may do and no service may.
  const toPolicy = (r: AppPolicyRow): AppPolicy => ({
    id: r.id, app: r.app, action: r.action, min_role: r.min_role,
    access: r.access === 'read' ? 'read' : 'write',
    ...(r.requires === 'person' || r.requires === 'session' ? { requires: r.requires } : {}),
    services: (r.services ?? '').split(',').map((v) => v.trim()).filter(Boolean),
    // A row written before 0.13 has none: no kind is refused.
    ...(denyKindsOf(r.deny_kinds).length ? { deny_kinds: denyKindsOf(r.deny_kinds) } : {}),
    created_at: r.created_at, updated_at: r.updated_at,
  })

  async function appRowByName(name: string): Promise<AppRow | null> {
    const res = await q.query<AppRow>('apps', { where: { name: { eq: name } }, limit: 1 })
    return res.rows[0] ?? null
  }

  async function policyRow(app: string, action: string): Promise<AppPolicyRow | null> {
    const res = await q.query<AppPolicyRow>('app_policies', {
      where: { app: { eq: app }, action: { eq: action } }, limit: 1,
    })
    return res.rows[0] ?? null
  }

  /**
   * Boot-time registration: make this service's record of the app equal to
   * its manifest.
   *
   * The manifest is the app's own statement of what its actions ask for, so
   * it is authoritative: a changed action is updated (an app that tightens
   * `deal.delete` from admin to owner gets owner), a new one is added, and one
   * that left the manifest is removed, which makes it `no_policy` — refused.
   * Until 0.12 this only filled gaps, to keep "an admin's override" safe
   * across redeploys; but nothing could make such an override, and the effect
   * was that an app could never tighten its own rule. What an organization
   * changes for itself (clave #164) will live in a layer of its own, which
   * registration does not touch.
   *
   * Idempotent: registering the same manifest twice writes nothing the second
   * time.
   */
  async function registerManifest(manifest: AppManifest, audit: Audit): Promise<RegisteredApp> {
    const now = Date.now()
    const existing = await appRowByName(manifest.name)
    if (existing) {
      if (existing.origin !== manifest.origin) {
        await apps.emit(existing.id, await version(existing.id), 'AppOriginChanged', { origin: manifest.origin, at: now }, audit)
      }
    } else {
      const id = AppEvents.newId()
      await apps.emit(id, 0, 'AppRegistered', { name: manifest.name, origin: manifest.origin, at: now }, audit)
    }

    const before = new Map((await q.query<AppPolicyRow>('app_policies', { where: { app: { eq: manifest.name } } })).rows.map((r) => [r.action, r]))
    for (const [action, declared] of Object.entries(manifest.actions)) {
      const spec = typeof declared === 'string' ? { min_role: declared } : declared
      const want = {
        app: manifest.name,
        action,
        min_role: spec.min_role,
        access: spec.access ?? 'write',
        requires: spec.requires ?? '',
        services: [...new Set(spec.services ?? [])].sort().join(','),
        deny_kinds: [...new Set(spec.deny_kinds ?? [])].sort().join(','),
        at: now,
      } as const
      const row = before.get(action)
      before.delete(action)
      if (!row) {
        await policies.emit(AppPolicyEvents.newId(), 0, 'PolicyDeclared', want, audit)
        continue
      }
      const same = row.min_role === want.min_role
        && (row.access ?? 'write') === want.access
        && (row.requires ?? '') === want.requires
        && [...new Set((row.services ?? '').split(',').filter(Boolean))].sort().join(',') === want.services
        && denyKindsOf(row.deny_kinds).join(',') === want.deny_kinds
      if (!same) await policies.emit(row.id, await version(row.id), 'PolicyDeclared', want, audit)
    }
    // What is left was declared once and is not any more.
    for (const row of before.values()) {
      await policies.emit(row.id, await version(row.id), 'PolicyRemoved', { at: now }, audit)
    }
    return toApp((await appRowByName(manifest.name))!)
  }

  /** Explicit override of an action's minimum role. */
  async function setPolicy(app: string, action: string, minRole: Role, audit: Audit): Promise<AppPolicy> {
    const now = Date.now()
    const existing = await policyRow(app, action)
    if (existing) {
      await policies.emit(existing.id, await version(existing.id), 'PolicySet', { app, action, min_role: minRole, at: now }, audit)
      return toPolicy({ ...existing, min_role: minRole, updated_at: now })
    }
    const pid = AppPolicyEvents.newId()
    await policies.emit(pid, 0, 'PolicySet', { app, action, min_role: minRole, at: now }, audit)
    return toPolicy((await policyRow(app, action))!)
  }

  async function listApps(): Promise<RegisteredApp[]> {
    const res = await q.query<AppRow>('apps', { sort: ['name'] })
    return res.rows.map(toApp)
  }

  async function listPolicies(app: string): Promise<AppPolicy[]> {
    const res = await q.query<AppPolicyRow>('app_policies', { where: { app: { eq: app } }, sort: ['action'] })
    return res.rows.map(toPolicy)
  }

  /**
   * One action against one principal: the whole decision, in one place.
   *
   * An app says what each of its actions needs in the manifest it registers.
   * **An action nobody declared is refused**, for everyone, with
   * `reason: no_policy` — whether the app registered no manifest at all or only
   * left this action out. Refusing is the safe way to be wrong: if an
   * undeclared action were open to members, an app whose registration failed
   * at boot, or a new action someone forgot to add, would quietly be open to
   * the whole organization.
   *
   * A declared action is then tested in this order, and the first failure is
   * the reason given: the kind of credential (a service as itself is allowed
   * only where it is named; `requires` closes an action to keys, or to
   * everything but a signed-in person), then what the credential is limited to
   * (`read` cannot `write`), then the role. A role only ever widens what the
   * credential's limits leave: nothing here lets a key do more than its scope.
   */
  function verdict(policy: AppPolicy | undefined, who: Principal, role: Role | 'none', refusal?: AgentRefusal): CheckResult {
    const shown: Role | 'none' | 'service' = who.kind === 'service' ? 'service' : role
    // An agent this organization does not let work: said first, whatever it asked,
    // so a product can tell the person what to do and not answer a bare no.
    if (refusal) return { allowed: false, role: 'none', ...(policy ? { min_role: policy.min_role } : {}), reason: refusal }
    if (!policy) return { allowed: false, role: shown, reason: 'no_policy' }
    const base = { role: shown, min_role: policy.min_role }

    if (who.kind === 'service') {
      return policy.services.includes(who.identity)
        ? { allowed: true, ...base }
        : { allowed: false, ...base, reason: 'service_not_allowed' }
    }
    // An action may close itself to a kind of principal whatever its role.
    const kind = denyKindOf(who)
    if (kind && policy.deny_kinds?.includes(kind)) return { allowed: false, ...base, reason: 'kind_not_allowed' }
    if (policy.requires === 'session' && (who.kind === 'key' || who.credential.kind !== 'session')) {
      return { allowed: false, ...base, reason: 'session_only' }
    }
    if (policy.requires === 'person' && who.kind === 'key') {
      return { allowed: false, ...base, reason: 'person_only' }
    }
    const scopes = who.credential.scopes
    if (scopes && !(policy.access === 'read' ? scopes.includes('read') || scopes.includes('write') : scopes.includes('write'))) {
      return { allowed: false, ...base, reason: 'insufficient_scope' }
    }
    if (!roleAtLeast(role, policy.min_role)) return { allowed: false, ...base, reason: 'insufficient_role' }
    return { allowed: true, ...base }
  }

  // ── agents' standing in an organization ────────────────────────────────────
  //
  // iam says an agent exists and whose it is; the organization says whether it
  // may work *here*. The standing is written the first time the organization is
  // asked about the agent (one event for the pair, never one per call), and an
  // owner or admin approves or suspends it. What is decided at each call is the
  // current policy applied to what is stored: `approved` and `suspended` are
  // decisions; `seen` and `pending` only say what the policy made of the agent
  // when it first appeared, so changing the policy changes every agent that has
  // not been decided on.

  const standingId = (orgId: string, agentId: string) => derivedId('agent_standing', orgId, agentId)
  const allowanceId = (orgId: string, userId: string) => derivedId('member_agents', orgId, userId)
  const lastSeen = new Map<string, number>()
  const LAST_SEEN_MAX = 50_000

  async function standingRow(orgId: string, agentId: string): Promise<AgentStandingRow | null> {
    const res = await q.query<AgentStandingRow>('agent_standing', { where: { id: { eq: standingId(orgId, agentId) } }, limit: 1 })
    return res.rows[0] ?? null
  }

  async function agentPolicyOf(orgId: string): Promise<AgentPolicy> {
    return policyOfRow((await q.query<OrgRow>('orgs', { where: { id: { eq: orgId } }, limit: 1 })).rows[0])
  }

  async function memberAgentsAllowed(orgId: string, userId: string): Promise<boolean> {
    const res = await q.query<MemberAgentsRow>('member_agents', { where: { id: { eq: allowanceId(orgId, userId) } }, limit: 1 })
    return !!res.rows[0]
  }

  /** What the policy asks of an agent nobody has decided on: may it work? */
  async function policyLetsIn(policy: AgentPolicy, orgId: string, ownerId: string): Promise<boolean> {
    if (policy === 'open') return true
    if (policy === 'member') return memberAgentsAllowed(orgId, ownerId)
    return false
  }

  /** The first sight of an agent, written once; a second writer is refused by the version and reads what the first wrote. */
  async function noteAgent(orgId: string, agent: { agent_id: string; actor: string; owner_id: string }, state: 'seen' | 'pending' | 'approved', audit: Audit): Promise<void> {
    try {
      await standings.emit(standingId(orgId, agent.agent_id), 0, 'AgentSeen', {
        org_id: orgId, agent_id: agent.agent_id, actor: agent.actor, owner_id: agent.owner_id, state, at: Date.now(),
      }, audit)
    } catch (err) {
      if (!(err instanceof FoldBaseError && err.status === 409)) throw err
    }
  }

  /**
   * Why this agent may not work in this organization, or `null` when it may.
   * `record` writes the first sight (what a decision does); a plain read of the
   * organization does not, and treats an agent never seen as the policy would.
   *
   *  · the agent itself: suspended is refused; otherwise approved works; the
   *    rest depends on the policy (`open` lets in, `member` needs the owner's
   *    agents allowed, `agent` needs approval);
   *  · the connection behind `act`, which the token names but the policy does
   *    not ask for: only a suspension stops it.
   */
  async function agentRefusal(orgId: string, agent: AgentRef, opts: { record: boolean; audit?: Audit }): Promise<AgentRefusal | null> {
    const policy = await agentPolicyOf(orgId)
    const now = Date.now()
    if (lastSeen.size >= LAST_SEEN_MAX) lastSeen.clear()

    async function stateOf(who: { agent_id: string; actor: string }, gated: boolean): Promise<'suspended' | 'allowed' | 'pending'> {
      lastSeen.set(`${orgId}\u0000${who.agent_id}`, now)
      let row = await standingRow(orgId, who.agent_id)
      const lets = gated ? await policyLetsIn(policy, orgId, agent.owner_id) : true
      if (!row && opts.record && opts.audit) {
        // Where approval is asked for, an owner's or admin's agent starts approved; a later
        // demotion leaves it so, and agents first seen after it start pending.
        const ownerRole = gated && policy !== 'open' ? await roleOf(orgId, agent.owner_id) : null
        const start = ownerRole === 'owner' || ownerRole === 'admin' ? 'approved' : lets ? 'seen' : 'pending'
        await noteAgent(orgId, { ...who, owner_id: agent.owner_id }, start, opts.audit)
        row = await standingRow(orgId, who.agent_id)
      }
      if (row?.state === 'suspended') return 'suspended'
      if (!gated || row?.state === 'approved' || lets) return 'allowed'
      return 'pending'
    }

    const own = await stateOf(agent, true)
    const through = agent.act ? await stateOf({ agent_id: agent.act.id, actor: agent.act.actor }, false) : 'allowed'
    if (own === 'suspended' || through === 'suspended') return 'agent_suspended'
    return own === 'pending' ? 'agent_pending_approval' : null
  }

  /** What an organization has seen of its agents, as the Agents tab shows them. */
  async function listAgents(orgId: string): Promise<{ agent_policy: AgentPolicy; agents: AgentStanding[]; allowed_members: string[] }> {
    const policy = await agentPolicyOf(orgId)
    const rows = (await q.query<AgentStandingRow>('agent_standing', { where: { org_id: { eq: orgId } }, sort: ['-created_at'], limit: 1000 })).rows
    const allowed = (await q.query<MemberAgentsRow>('member_agents', { where: { org_id: { eq: orgId } }, limit: 1000 })).rows.map((r) => r.user_id)
    const agents: AgentStanding[] = rows.map((r) => {
      const member_allowed = allowed.includes(r.owner_id)
      const state: AgentStanding['state'] = r.state === 'suspended' || r.state === 'approved' ? r.state
        : policy === 'open' || (policy === 'member' && member_allowed) ? 'seen' : 'pending'
      return {
        agent_id: r.agent_id, actor: r.actor, owner_id: r.owner_id, state,
        first_seen_at: r.created_at,
        last_seen_at: Math.max(r.created_at, lastSeen.get(`${orgId}\u0000${r.agent_id}`) ?? 0),
        member_allowed,
      }
    })
    return { agent_policy: policy, agents, allowed_members: allowed }
  }

  /** What each agent seen here is now (`seen | pending | approved | suspended`), by agent id; an agent never seen is not in it. */
  async function standingStates(orgId: string): Promise<Map<string, AgentStanding['state']>> {
    return new Map((await listAgents(orgId)).agents.map((a) => [a.agent_id, a.state]))
  }

  /** Choose what the organization asks of an agent. The same choice again writes nothing. */
  async function setAgentPolicy(orgId: string, policy: AgentPolicy, audit: Audit): Promise<AgentPolicy> {
    const cur = (await q.query<OrgRow>('orgs', { where: { id: { eq: orgId } }, limit: 1 })).rows[0]
    if (!cur) throw new StoreError(404, 'not_found')
    if (policyOfRow(cur) === policy) return policy
    await orgs.emit(orgId, await version(orgId), 'AgentPolicySet', { agent_policy: policy, at: Date.now() }, audit)
    return policy
  }

  /** Approve (also takes back a suspension) or suspend one agent here. It must have been seen; the same decision again writes nothing. */
  async function decideAgent(orgId: string, agentId: string, decision: 'approved' | 'suspended', audit: Audit): Promise<void> {
    const row = await standingRow(orgId, agentId)
    if (!row) throw new StoreError(404, 'not_found', 'this organization has not seen that agent')
    if (row.state === decision) return
    const id = standingId(orgId, agentId)
    await standings.emit(id, await version(id), decision === 'approved' ? 'AgentApproved' : 'AgentSuspended', { state: decision, at: Date.now() } as never, audit)
  }

  /** Under policy `member`: allow, or stop allowing, every agent of a member. The same choice again writes nothing. */
  async function setMemberAgents(orgId: string, userId: string, allow: boolean, audit: Audit): Promise<void> {
    if (!(await roleOf(orgId, userId))) throw new StoreError(404, 'not_found')
    const now = await memberAgentsAllowed(orgId, userId)
    if (now === allow) return
    const id = allowanceId(orgId, userId)
    if (allow) await allowances.emit(id, await version(id), 'MemberAgentsAllowed', { org_id: orgId, user_id: userId, at: Date.now() }, audit)
    else await allowances.emit(id, await version(id), 'MemberAgentsDisallowed', { at: Date.now() }, audit)
  }

  /** The role a principal acts with at a scope, and the organization that scope is in. */
  async function roleAt(who: Principal, scopeId: string, audit?: AuditFor): Promise<{ org_id: string; role: Role | 'none'; refusal?: AgentRefusal }> {
    const orgId = await orgOfScope(scopeId)
    if (who.kind === 'service') return { org_id: orgId, role: 'none' }
    // A credential bound to an organization answers for that one only: asked
    // about another, it is nobody there (the same answer a stranger gets).
    if (who.bound !== undefined && (await orgRowByRef(who.bound))?.id !== orgId) return { org_id: orgId, role: 'none' }
    // A key has no membership: it acts with the role its issuer gave it.
    if (who.kind === 'key') return { org_id: orgId, role: who.credential.role ?? 'none' }
    if (!who.user_id) return { org_id: orgId, role: 'none' }
    const role = (await effectiveRole(who.user_id, scopeId)).role
    // An agent has its person's role here only if this organization lets it
    // work. Only a member's agent is noted: a stranger's agent asking costs a
    // refusal and leaves nothing behind.
    const agent = agentOf(who)
    if (agent && role !== 'none') {
      const refusal = await agentRefusal(orgId, agent, { record: true, audit: audit ? audit(orgId) : serviceAudit('org-service') })
      if (refusal) return { org_id: orgId, role: 'none', refusal }
    }
    return { org_id: orgId, role }
  }

  /** The decision and the organization it was about. */
  async function decide(input: { app: string; action: string; scope_id: string; principal: Principal; audit?: AuditFor }): Promise<{ result: CheckResult; org_id: string }> {
    const { org_id, role, refusal } = await roleAt(input.principal, input.scope_id, input.audit)
    const row = await policyRow(input.app, input.action)
    return { result: verdict(row ? toPolicy(row) : undefined, input.principal, role, refusal), org_id }
  }

  /** May this principal do this action here? Deny-by-default. */
  async function check(input: { app: string; action: string; scope_id: string; principal: Principal; audit?: AuditFor }): Promise<CheckResult> {
    return (await decide(input)).result
  }

  // ── refused decisions ──────────────────────────────────────────────────────

  const DENIAL_WINDOW_MS = 60_000
  const DENIAL_MAX_KEYS = 10_000
  const recent = new Map<string, number>()

  /**
   * Write down that this was refused, at most once a minute for the same
   * actor, app, action, scope and reason (in this process; a bounded map).
   * Never throws: recording is not part of the answer.
   */
  async function recordDenial(
    d: { app: string; action: string; scope_id: string; org_id: string; reason: string; who: Actor; request_id: string },
    audit: Audit,
  ): Promise<void> {
    const now = Date.now()
    const key = [d.who.actor, d.app, d.action, d.scope_id, d.reason].join('\u0000')
    const last = recent.get(key)
    if (last !== undefined && now - last < DENIAL_WINDOW_MS) return
    if (recent.size >= DENIAL_MAX_KEYS) recent.clear()
    recent.set(key, now)
    try {
      await denials.emit(AuthzDenialEvents.newId(), 0, 'DecisionRefused', {
        app: d.app, action: d.action, scope_id: d.scope_id, org_id: d.org_id, reason: d.reason,
        kind: d.who.kind, actor: d.who.actor, actor_id: d.who.actor_id,
        on_behalf_of: d.who.on_behalf_of ?? null, via: d.who.via, credential_id: d.who.credential_id ?? null,
        request_id: d.request_id, at: now,
      }, audit)
    } catch (err) {
      recent.delete(key)
      console.error('[org] could not record a refused decision:', err)
    }
  }

  const encodeCursor = (r: { created_at: number; id: string }) => Buffer.from(`${r.created_at}:${r.id}`).toString('base64url')
  function decodeCursor(c: string): { at: number; id: string } {
    const [at, ...rest] = Buffer.from(c, 'base64url').toString().split(':')
    const n = Number(at)
    if (!Number.isInteger(n) || !rest.length) throw new StoreError(400, 'bad_cursor', 'that cursor is not one this service gave')
    return { at: n, id: rest.join(':') }
  }

  /** An organization's refused decisions, newest first. `next_cursor` is null at the end. */
  async function listDenials(orgId: string, opts: { limit?: number; after?: string } = {}): Promise<{ denials: AuthzDenial[]; next_cursor: string | null }> {
    const asked = Math.trunc(opts.limit ?? NaN)
    const limit = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), 200) : 50
    const cur = opts.after ? decodeCursor(opts.after) : null
    const res = await q.query<AuthzDenialRow>('authz_denials', {
      where: cur
        ? { and: [{ org_id: { eq: orgId } }, { or: [{ created_at: { lt: cur.at } }, { and: [{ created_at: { eq: cur.at } }, { id: { lt: cur.id } }] }] }] }
        : { org_id: { eq: orgId } },
      sort: ['-created_at', '-id'],
      limit: limit + 1,
    })
    const page = res.rows.slice(0, limit)
    return { denials: page, next_cursor: res.rows.length > limit ? encodeCursor(page[page.length - 1]!) : null }
  }

  /**
   * Everything this principal may do in this app here: `check` for every
   * action the app declared, in one answer. A service fetches this once per
   * principal and organization, keeps it briefly, and tests it locally — the
   * deciding was done here.
   */
  async function permissions(input: { app: string; scope_id: string; principal: Principal; audit?: AuditFor }): Promise<PermissionSet> {
    const { org_id, role, refusal } = await roleAt(input.principal, input.scope_id, input.audit)
    const allowed = refusal ? [] : (await listPolicies(input.app))
      .filter((policy) => verdict(policy, input.principal, role).allowed)
      .map((policy) => policy.action)
    return { app: input.app, scope_id: org_id, role: input.principal.kind === 'service' ? 'service' : role, permissions: allowed, ...(refusal ? { reason: refusal } : {}) }
  }

  return {
    // orgs
    orgRowByRef, listOrgsForUser, listAllOrgs, createOrg, getOrg, updateOrg, setOrgMetadata, archiveOrg,
    // members
    roleOf, listMembers, addMember, changeMemberRole, removeMember, soleOwnerOrgs, leaveAll,
    // invitations
    listInvitations, createInvitation, revokeInvitation, listInvitationsForEmail, acceptInvitation, declineInvitation,
    // scopes
    listScopes, scopeByRef, scopeInOrgByRef, createScope, updateScope, archiveScope, provisionDefaults,
    // PDP
    effectiveRole, orgOfScope, agentRefusal, listAgents, standingStates, setAgentPolicy, decideAgent, setMemberAgents, check, decide, permissions, recordDenial, listDenials, registerManifest, setPolicy, listApps, listPolicies,
    // helpers
    toScope,
    _PARENT_KIND: PARENT_KIND,
  }
}
