import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { isSession } from '@baseworks/auth/principal'
import { auditOf, requireAuth } from '../lib/auth.js'
import { actingPerson, boundOrgId, forwardable } from '../lib/acting.js'
import { StoreError, type Store } from '../store.js'
import { Role } from '@baseworks/org/events'
import { callerEmail, EmailUnavailable, StoreNotFound } from '../lib/caller-email.js'
import { profilesFor } from '../lib/identity.js'

const slug = z.string().min(1).regex(/^[a-z0-9-]+$/)

function fail(err: unknown): never {
  if (err instanceof StoreError) throw err
  throw new StoreError(500, 'internal', (err as Error).message)
}

export function orgsRouter(store: Store) {
  const app = new Hono()
  app.use('*', requireAuth)
  // Who acts here: the person behind the token, a signed-in one for every write.
  for (const path of ['/orgs', '/orgs/*', '/invitations', '/invitations/*']) app.use(path, actingPerson(store))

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
      const member = await store
        .changeMemberRole(orgId, c.req.param('userId'), c.req.valid('json').role, auditOf(c, { org_id: orgId }))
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
