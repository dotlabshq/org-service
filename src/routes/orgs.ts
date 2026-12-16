import { Hono } from 'hono'
import type { Context } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { isSession } from '@baseworks/auth/principal'
import { auditOf, requireAuth } from '../lib/auth.js'
import { actingPerson, boundOrgId, forwardable } from '../lib/acting.js'
import { normaliseEmail, StoreError, type Store } from '../store.js'
import { AgentPolicy, Role } from '@baseworks/org/events'
import type { DirectoryAgent, Directory, Invitation, MemberRef, Membership, ResolvedMember } from '@baseworks/org'
import { callerEmail, EmailUnavailable, StoreNotFound } from '../lib/caller-email.js'
import { profilesFor } from '../lib/identity.js'
import { actOf } from '../lib/act.js'
import { agentsOfUsers, type IamAgent } from '../lib/iam-agents.js'
import { refuseServiceCall } from '../lib/service-callers.js'
import { admissionOn, admit, countRoles, ownedIds, type Admission } from '../lib/admission.js'

const slug = z.string().min(1).regex(/^[a-z0-9-]+$/)

function fail(err: unknown): never {
  if (err instanceof StoreError) throw err
  throw new StoreError(500, 'internal', (err as Error).message)
}

export function orgsRouter(store: Store) {
  const app = new Hono()
  app.use('*', requireAuth)
  // Who acts here: the person behind the token, a signed-in one for every write.
  for (const path of ['/orgs', '/orgs/*', '/invitations', '/invitations/*', '/members/resolve']) app.use(path, actingPerson(store))

  /**
   * Services allowed to write memberships, by token subject:
   *
   *   ORG_MEMBERSHIP_WRITERS=zone9-api,other-service
   *
   * Deny by default — an empty list means no service may. This exists because
   * the alternative in practice was worse: a product API that needed to add a
   * member was minting a token *as the inviting user* with the shared signing
   * secret, because acting as itself was not allowed. Naming the service here
   * grants exactly that one power, to exactly those services, and lets the
   * impersonation stop.
   *
   * It is an allowlist rather than "any service token" because a membership
   * write grants access to somebody's resources; reading the org list does not.
   */
  function mayWriteMembership(subject: string): boolean {
    const allowed = (process.env['ORG_MEMBERSHIP_WRITERS'] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    return allowed.includes(subject)
  }

  async function requireOrg(ref: string, userId: string, roles?: Role[]): Promise<{ org_id: string }> {
    const row = await store.orgRowByRef(ref)
    if (!row) throw new StoreError(404, 'not_found')
    if (roles) {
      const role = await store.roleOf(row.id, userId)
      if (!role || !roles.includes(role)) throw new StoreError(403, 'forbidden')
    }
    return { org_id: row.id }
  }

  const actorOf = (c: Context) => ({ user_id: c.get('auth').user_id as string, actor: auditOf(c).actor })

  /**
   * Ask the product before a seat is taken (`lib/admission.ts`); after the
   * caller's own right to do it was checked, before anything is written. `seat`
   * says which role is held today, from the organization as it is now; `null`
   * means nothing would change, or the store will refuse it: nobody is asked.
   */
  async function admitSeat(
    c: Context, orgId: string, role: Role,
    seat: (now: { members: Membership[]; invitations: Invitation[] }) => Pick<Admission, 'action' | 'from_role'> | null,
  ): Promise<void> {
    if (!admissionOn()) return
    const [members, invitations] = await Promise.all([store.listMembers(orgId), store.listInvitations(orgId)])
    const what = seat({ members, invitations })
    if (!what || what.from_role === role) return
    // Listed oldest first: the first owner is the creator for as long as they own it.
    const owner = members.find((m) => m.role === 'owner')
    await admit({
      ...what, org_id: orgId, role, actor: actorOf(c),
      owner: owner ? { user_id: owner.user_id, org_ids: ownedIds(await store.listOrgsForUser(owner.user_id)) } : null,
      usage: { members: countRoles(members), invitations: countRoles(invitations) },
    })
  }

  app.get('/orgs', async (c) => {
    const auth = c.get('auth')
    const mine = await store.listOrgsForUser(auth.user_id)
    // A credential bound to one organization sees that one.
    const bound = await boundOrgId(store, c)
    return c.json({ orgs: bound === undefined ? mine : mine.filter((o) => o.id === bound) })
  })

  app.post('/orgs', zValidator('json', z.object({ name: z.string().min(1), slug: slug.optional() })), async (c) => {
    const auth = c.get('auth')
    const input = c.req.valid('json')
    if (admissionOn()) {
      await admit({
        action: 'create_org', org_id: null, role: 'owner', from_role: null, actor: actorOf(c),
        owner: { user_id: auth.user_id, org_ids: ownedIds(await store.listOrgsForUser(auth.user_id)) }, usage: null,
      })
    }
    const org = await store.createOrg({ name: input.name, slug: input.slug, owner_id: auth.user_id }, auditOf(c)).catch(fail)
    // The creator is made owner in the same breath; say so, as the list does.
    return c.json({ org: { ...org, role: 'owner' } }, 201)
  })

  /**
   * Read one org.
   *
   * Members of any role may read it; a service token may too, on the same basis
   * as `/v1/all-orgs` — a trusted caller that has done its own authorisation.
   *
   * A non-member gets **404, not 403**. 403 would confirm the org exists, which
   * turns a slug guess into a membership oracle: names, and whether a company
   * has an account here, leak one probe at a time. Until now this endpoint
   * checked nothing at all and any signed-in user could read any org by slug.
   */
  app.get('/orgs/:ref', async (c) => {
    const auth = c.get('auth')
    const row = await store.orgRowByRef(c.req.param('ref'))
    if (!row) return c.json({ error: 'not_found' }, 404)

    if (auth.token_type !== 'service') {
      const role = await store.roleOf(row.id, auth.user_id)
      if (!role) return c.json({ error: 'not_found' }, 404)
    } else {
      // Which services (ADR 0013 D6): none is named today; logged, refused under enforcement.
      const refused = refuseServiceCall(c, 'org.read', row.id)
      if (refused) return refused
    }

    const org = await store.getOrg(c.req.param('ref'))
    return c.json({ org })
  })

  app.patch('/orgs/:ref', zValidator('json', z.object({ name: z.string().min(1).optional(), slug: slug.optional() })), async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
    const org = await store.updateOrg(orgId, c.req.valid('json'), auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ org })
  })

  app.delete('/orgs/:ref', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner'])
    await store.archiveOrg(orgId, auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ ok: true })
  })

  /**
   * The decisions this organization's PDP refused, newest first: who asked
   * (kind, actor, for whom, through what), what and why. Needs an owner or an
   * admin who signed in; a token cannot read it. Page with `after` = the
   * previous answer's `next_cursor`.
   */
  app.get('/orgs/:ref/denials', async (c) => {
    const auth = c.get('auth')
    if (auth.token_type !== 'service' && !isSession(auth.principal)) {
      throw new StoreError(403, 'session_required', 'refused decisions are read by a signed-in admin')
    }
    const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
    const limit = c.req.query('limit')
    return c.json(await store.listDenials(orgId, {
      ...(limit ? { limit: Number(limit) } : {}),
      ...(c.req.query('after') ? { after: c.req.query('after')! } : {}),
    }).catch(fail))
  })

  // ── metadata ──────────────────────────────────────────────────────────────

  app.patch('/orgs/:ref/metadata', zValidator('json', z.record(z.unknown())), async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
    await store.setOrgMetadata(orgId, c.req.valid('json'), [], auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ ok: true })
  })

  app.delete('/orgs/:ref/metadata/:key', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
    await store.setOrgMetadata(orgId, {}, [c.req.param('key')], auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ ok: true })
  })

  // ── members ─────────────────────────────────────────────────────────────────

  /**
   * The org's members, with names where iam can supply them.
   *
   * The membership is what this service owns; the person is iam's. They are
   * joined here rather than by the caller because iam's user endpoints are not
   * published on the gateway — and because one batch call beats one call per
   * member. Without iam configured the list is the same list, without names.
   */
  app.get('/orgs/:ref/members', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin', 'member', 'viewer'])
    const members = await store.listMembers(orgId)
    const bearer = forwardable(c)
    const profiles = await profilesFor(members.map((m) => m.user_id), bearer)
    return c.json({
      members: members.map((m) => ({ ...m, ...(profiles.get(m.user_id) ?? {}) })),
    })
  })

  // ── resolving people by name or email ────────────────────────────────────────

  const norm = (v: string) => v.trim().normalize('NFC').toLowerCase()

  /**
   * Which members of this organization the given names or emails are. Only
   * this organization's members are ever candidates: the answer says nothing
   * about people elsewhere in the realm, which is what makes it safe to give
   * to every member and to their agents. An exact email (without regard to
   * case) or a name (without regard to case); several members with one name
   * are `ambiguous`, with who they are.
   */
  /** The agent names iam accepts for a role (the design's rule 5); anything else is not an agent that could ever exist. */
  const AGENT_NAME = /^[a-z][a-z0-9-]{0,31}$/

  async function resolveIn(c: Context, orgId: string, refs: string[]): Promise<MemberRef[]> {
    const members = await store.listMembers(orgId)
    const profiles = await profilesFor(members.map((m) => m.user_id), forwardable(c))
    // iam did not say who anyone is: "none" for everybody would be a wrong answer, not an empty one.
    if (members.length > 0 && profiles.size === 0) throw new StoreError(503, 'identity_unavailable', 'the names of this organization\'s members are not available right now')
    const people: Array<ResolvedMember & { keys: string[] }> = members.map((m) => {
      const p = profiles.get(m.user_id)
      return {
        user_id: m.user_id, role: m.role,
        ...(p?.email ? { email: p.email } : {}), ...(p?.name ? { name: p.name } : {}),
        keys: [p?.email, p?.name].filter((v): v is string => !!v).map(norm),
      }
    })
    const shown = ({ keys: _keys, ...rest }: ResolvedMember & { keys: string[] }): ResolvedMember => rest

    // Agents are asked of iam only when some ref is not a member.
    const byKey = (ref: string) => (norm(ref) ? people.filter((x) => x.keys.includes(norm(ref))) : [])
    const needsAgents = refs.some((r) => r.trim().toLowerCase().startsWith('agent:') || byKey(r).length === 0)
    const iam = needsAgents ? await agentsOfUsers(members.map((m) => m.user_id)) : null
    if (needsAgents && !iam) throw new StoreError(503, 'identity_unavailable', 'the agents of this organization\'s members are not available right now')
    const standing = needsAgents ? await store.standingStates(orgId) : new Map<string, string>()
    const memberIds = new Set(members.map((m) => m.user_id))
    const live = (iam?.agents ?? []).filter((a) => memberIds.has(a.owner_id) && a.state !== 'removed')
    const handleOwner = new Map(Object.entries(iam?.handles ?? {}).filter(([id]) => memberIds.has(id)).map(([id, h]) => [h.toLowerCase(), id]))
    const asAgent = (a: IamAgent): DirectoryAgent => ({
      agent_id: a.id, name: a.name, actor: a.actor, owner_id: a.owner_id, kind: a.kind,
      standing: (standing.get(a.id) ?? 'none') as DirectoryAgent['standing'],
    })

    return refs.map((ref): MemberRef => {
      const hits = byKey(ref)
      if (hits.length === 1) return { ref, result: 'member', member: shown(hits[0]!) }
      if (hits.length > 1) return { ref, result: 'ambiguous', candidates: hits.map(shown) }

      const text = norm(ref).replace(/^agent:/, '')
      const explicit = norm(ref).startsWith('agent:')
      const at = text.lastIndexOf('@')
      if (at > 0) {
        // name@handle: the handle must be one of this organization's members.
        const name = text.slice(0, at), handle = text.slice(at + 1)
        const owner = handleOwner.get(handle)
        if (!owner) return { ref, result: 'none' }
        const found = live.find((a) => a.owner_id === owner && a.name.toLowerCase() === name)
        if (found) return { ref, result: 'agent', agent: asAgent(found) }
        // A name its owner removed is not made again by first use: not unborn, and iam says so.
        if ((iam?.removed ?? []).some((r) => r.owner_id === owner && r.name.toLowerCase() === name)) return { ref, result: 'none', reason: 'agent_removed' }
        if (!AGENT_NAME.test(name)) return { ref, result: 'none' }
        return { ref, result: 'unborn', unborn: { name, owner_id: owner, actor: `agent:${name}@${iam!.handles[owner] ?? handle}` } }
      }
      if (explicit) return { ref, result: 'none' }
      // A bare name: an agent every member could mean, exactly one of them or it is ambiguous.
      const named = live.filter((a) => a.name.toLowerCase() === text)
      if (named.length === 0) return { ref, result: 'none' }
      if (named.length === 1) return { ref, result: 'agent', agent: asAgent(named[0]!) }
      return { ref, result: 'ambiguous', candidates: named.map(asAgent) }
    })
  }

  const ResolveBody = z.object({ refs: z.array(z.string().max(320)).max(50), org_id: z.string().min(1).optional() })

  /** A member, or a member's agent that may read, asks (a service is neither). */
  function memberAsking(c: Context): string {
    const auth = c.get('auth')
    if (auth.token_type === 'service') throw new StoreError(403, 'forbidden', 'a service does not resolve members; the person or agent it serves does')
    return auth.user_id
  }

  app.post('/orgs/:ref/members/resolve', zValidator('json', ResolveBody), async (c) => {
    const userId = memberAsking(c)
    const row = await store.orgRowByRef(c.req.param('ref'))
    if (!row || !(await store.roleOf(row.id, userId))) throw new StoreError(404, 'not_found')
    return c.json({ results: await resolveIn(c, row.id, c.req.valid('json').refs) })
  })

  /**
   * The organization's people and their agents, for its members and for a
   * member's agent that may read (the door is `actingPerson`, which also turns
   * away a suspended agent). It only reads: nothing is recorded, and approving
   * stays with an owner or admin on the Agents tab.
   */
  app.get('/orgs/:ref/directory', async (c) => {
    const userId = memberAsking(c)
    const row = await store.orgRowByRef(c.req.param('ref'))
    if (!row || !(await store.roleOf(row.id, userId))) throw new StoreError(404, 'not_found')
    const members = await store.listMembers(row.id)
    const profiles = await profilesFor(members.map((m) => m.user_id), forwardable(c))
    const iam = await agentsOfUsers(members.map((m) => m.user_id))
    if (!iam) throw new StoreError(503, 'identity_unavailable', 'the people and agents of this organization are not available right now')
    const standing = await store.standingStates(row.id)
    const ids = new Set(members.map((m) => m.user_id))
    const out: Directory = {
      members: members.map((m) => {
        const p = profiles.get(m.user_id)
        const handle = iam.handles[m.user_id]
        return { user_id: m.user_id, role: m.role, ...(p?.email ? { email: p.email } : {}), ...(p?.name ? { name: p.name } : {}), ...(handle ? { handle } : {}) }
      }),
      agents: iam.agents.filter((a) => ids.has(a.owner_id) && a.state !== 'removed').map((a): DirectoryAgent => ({
        agent_id: a.id, name: a.name, actor: a.actor, owner_id: a.owner_id, kind: a.kind,
        standing: (standing.get(a.id) ?? 'none') as DirectoryAgent['standing'],
      })),
    }
    return c.json(out)
  })

  /**
   * The same, for a caller that names its organization the way products do: in
   * the body, in `X-Org-Id`, or by the organization its credential is bound to.
   */
  app.post('/members/resolve', zValidator('json', ResolveBody), async (c) => {
    const userId = memberAsking(c)
    const input = c.req.valid('json')
    const bound = c.get('auth').principal.org_id
    const ref = input.org_id ?? c.req.header('X-Org-Id') ?? bound
    if (!ref) throw new StoreError(400, 'org_required', 'name the organization: org_id in the body, or X-Org-Id')
    const row = await store.orgRowByRef(ref)
    const boundRow = bound ? await store.orgRowByRef(bound) : undefined
    if (!row || (boundRow && boundRow.id !== row.id) || !(await store.roleOf(row.id, userId))) throw new StoreError(404, 'not_found')
    // The path version is gated at the door by `actingPerson`; this one names its organization itself.
    const p = c.get('auth').principal
    if (p.kind === 'agent') {
      const act = actOf(p)
      const refusal = await store.agentRefusal(row.id, { agent_id: p.id, actor: p.actor, owner_id: userId, ...(act ? { act } : {}) }, { record: false })
      if (refusal) throw new StoreError(403, refusal)
    }
    return c.json({ results: await resolveIn(c, row.id, input.refs) })
  })

  // ── agents' standing ─────────────────────────────────────────────────────────
  //
  // What this organization asks of an agent before it works here, and which
  // agents it has seen. Reading is for an owner or an admin; deciding is for an
  // owner or an admin who signed in (`actingPerson` refuses a token or an agent
  // on every write). The agent itself is iam's: this is only its standing here.

  app.get('/orgs/:ref/agents', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
    const list = await store.listAgents(orgId).catch(fail)
    const profiles = await profilesFor(list.agents.map((a) => a.owner_id), forwardable(c))
    return c.json({
      ...list,
      agents: list.agents.map((a) => {
        const p = profiles.get(a.owner_id)
        return { ...a, ...(p?.email ? { owner_email: p.email } : {}), ...(p?.name ? { owner_name: p.name } : {}) }
      }),
    })
  })

  app.put('/orgs/:ref/agent-policy', zValidator('json', z.object({ agent_policy: AgentPolicy })), async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
    return c.json({ agent_policy: await store.setAgentPolicy(orgId, c.req.valid('json').agent_policy, auditOf(c, { org_id: orgId })).catch(fail) })
  })

  for (const decision of ['approve', 'suspend'] as const) {
    app.post(`/orgs/:ref/agents/:agentId/${decision}`, async (c) => {
      const auth = c.get('auth')
      const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
      await store.decideAgent(orgId, decodeURIComponent(c.req.param('agentId')), decision === 'approve' ? 'approved' : 'suspended', auditOf(c, { org_id: orgId })).catch(fail)
      return c.json({ ok: true })
    })
  }

  for (const allow of [true, false]) {
    app.on(allow ? 'POST' : 'DELETE', '/orgs/:ref/members/:userId/agents', async (c) => {
      const auth = c.get('auth')
      const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
      await store.setMemberAgents(orgId, decodeURIComponent(c.req.param('userId')), allow, auditOf(c, { org_id: orgId })).catch(fail)
      return c.json({ ok: true })
    })
  }

  /**
   * Resolve the org for a membership write.
   *
   * An owner or admin may do it. So may a service named in
   * ORG_MEMBERSHIP_WRITERS, acting as itself — the audit trail then records the
   * service as the actor, which is the truth, instead of a user who never
   * pressed anything.
   */
  async function orgForMembershipWrite(c: {
    req: { param: (k: string) => string }
  }, auth: { user_id: string; token_type: string }): Promise<{ org_id: string }> {
    if (auth.token_type === 'service') {
      if (!mayWriteMembership(auth.user_id)) throw new StoreError(403, 'forbidden')
      const row = await store.orgRowByRef(c.req.param('ref'))
      if (!row) throw new StoreError(404, 'not_found')
      return { org_id: row.id }
    }
    return requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
  }

  app.post('/orgs/:ref/members', zValidator('json', z.object({ user_id: z.string().min(1), role: Role })), async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await orgForMembershipWrite(c, auth)
    const input = c.req.valid('json')
    await admitSeat(c, orgId, input.role, ({ members }) => {
      // Adding somebody who is in already changes their role.
      const held = members.find((m) => m.user_id === input.user_id)
      return held ? { action: 'change_role', from_role: held.role } : { action: 'add_member', from_role: null }
    })
    const member = await store.addMember({ org_id: orgId, user_id: input.user_id, role: input.role }, auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ member }, 201)
  })

  /**
   * Change a member's role.
   *
   * Separate from POST, which adds. Sending this for somebody who is not a
   * member answers 404 instead of quietly enrolling them: the two are different
   * decisions and an admin who mistypes a user id should be told so.
   */
  app.patch(
    '/orgs/:ref/members/:userId',
    zValidator('json', z.object({ role: Role })),
    async (c) => {
      const auth = c.get('auth')
      const { org_id: orgId } = await orgForMembershipWrite(c, auth)
      const { role } = c.req.valid('json')
      await admitSeat(c, orgId, role, ({ members }) => {
        const held = members.find((m) => m.user_id === c.req.param('userId'))
        return held ? { action: 'change_role', from_role: held.role } : null // not a member: the store's 404
      })
      const member = await store
        .changeMemberRole(orgId, c.req.param('userId'), role, auditOf(c, { org_id: orgId }))
        .catch(fail)
      return c.json({ member })
    },
  )

  app.delete('/orgs/:ref/members/:userId', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await orgForMembershipWrite(c, auth)
    await store.removeMember(orgId, c.req.param('userId'), auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ ok: true })
  })

  // ── invitations ─────────────────────────────────────────────────────────────
  //
  // An invitation is a pending intent addressed to an email. Accepting one
  // writes the membership; the invitation events remain the record of who
  // invited whom.

  /** The caller's email, or a 409 that says why it could not be determined. */
  async function emailOf(c: { req: { header: (k: string) => string | undefined } }, auth: { user_id: string; email?: string }): Promise<string> {
    const bearer = forwardable(c)
    try {
      return await callerEmail(auth, bearer)
    } catch (err) {
      if (err instanceof EmailUnavailable) throw new StoreError(409, 'email_unavailable', err.message)
      if (err instanceof StoreNotFound) throw new StoreError(409, 'no_email', err.message)
      throw err
    }
  }

  /**
   * `invited_by` is a user id, which is the truth but not readable. Resolved the
   * same way members are, so a pending list says who sent it.
   */
  async function withInviter<T extends { invited_by: string }>(
    rows: T[],
    c: { req: { header: (k: string) => string | undefined } },
  ): Promise<(T & { invited_by_email?: string; invited_by_name?: string })[]> {
    const bearer = forwardable(c)
    const profiles = await profilesFor(rows.map((r) => r.invited_by), bearer)
    return rows.map((r) => {
      const p = profiles.get(r.invited_by)
      return {
        ...r,
        ...(p?.email ? { invited_by_email: p.email } : {}),
        ...(p?.name ? { invited_by_name: p.name } : {}),
      }
    })
  }

  app.get('/orgs/:ref/invitations', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
    return c.json({ invitations: await withInviter(await store.listInvitations(orgId), c) })
  })

  app.post(
    '/orgs/:ref/invitations',
    zValidator('json', z.object({ email: z.string().min(3).includes('@'), role: Role })),
    async (c) => {
      const auth = c.get('auth')
      const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
      const input = c.req.valid('json')
      // The same email again at the same role is the same invitation; at another role it is issued again.
      await admitSeat(c, orgId, input.role, ({ invitations }) =>
        ({ action: 'invite', from_role: invitations.find((i) => i.email === normaliseEmail(input.email))?.role ?? null }))
      const invitation = await store
        .createInvitation({ org_id: orgId, email: input.email, role: input.role, invited_by: auth.user_id }, auditOf(c, { org_id: orgId }))
        .catch(fail)
      return c.json({ invitation }, 201)
    },
  )

  app.delete('/orgs/:ref/invitations/:id', async (c) => {
    const auth = c.get('auth')
    const { org_id: orgId } = await requireOrg(c.req.param('ref'), auth.user_id, ['owner', 'admin'])
    await store.revokeInvitation(orgId, c.req.param('id'), auditOf(c, { org_id: orgId })).catch(fail)
    return c.json({ ok: true })
  })

  /** The caller's own pending invitations, across every org. */
  app.get('/invitations', async (c) => {
    const auth = c.get('auth')
    const email = await emailOf(c, auth)
    // "Somebody invited you" is not an invitation anyone can act on. The org's
    // name comes from the store; who sent it is resolved here.
    const bound = await boundOrgId(store, c)
    const mine = await store.listInvitationsForEmail(email)
    return c.json({ invitations: await withInviter(bound === undefined ? mine : mine.filter((i) => i.org_id === bound), c) })
  })

  /**
   * Accept an invitation.
   *
   * The id is checked against the caller's own email, so an id seen in a log or
   * a screenshot is not enough to join an org — the invitation has to have been
   * addressed to you. A mismatch answers 404 rather than 403, which would
   * confirm the id is real.
   */
  app.post('/invitations/:id/accept', async (c) => {
    const auth = c.get('auth')
    // An invitation is a person's to accept (ADR 0004): a service is not one, whatever its token says about an email.
    if (auth.token_type === 'service') throw new StoreError(403, 'forbidden', 'a service does not accept invitations')
    const email = await emailOf(c, auth)
    const member = await store.acceptInvitation(c.req.param('id'), auth.user_id, email, auditOf(c)).catch(fail)
    return c.json({ member }, 201)
  })

  /**
   * Decline an invitation — the invitee's own refusal, checked against their
   * email the same way accepting is. An organisation withdrawing an offer is a
   * different act with a different endpoint (DELETE on the org's invitation)
   * and a different event.
   */
  app.post('/invitations/:id/decline', async (c) => {
    const auth = c.get('auth')
    if (auth.token_type === 'service') throw new StoreError(403, 'forbidden', 'a service does not decline invitations')
    const email = await emailOf(c, auth)
    await store.declineInvitation(c.req.param('id'), auth.user_id, email, auditOf(c)).catch(fail)
    return c.json({ ok: true })
  })

  return app
}
