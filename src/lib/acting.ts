import type { Context, MiddlewareHandler, Next } from 'hono'
import { isSession, mayRead, personOf } from '@baseworks/auth/principal'
import { StoreError, type Store } from '../store.js'
import { actOf } from './act.js'

/** A POST that only reads: asking who some names are changes nothing, so it needs `read`, not a session. */
const READS_BY_POST = /\/members\/resolve$/

/**
 * Who a request to org-service's own routes acts as (workspace ADR 0004).
 *
 * These routes used to act on `auth.user_id`, which for a narrowed token or an
 * agent is not the person, and let every caller that was not a service do
 * what a signed-in person may. Now:
 *
 *  · The person a request acts as is `personOf(principal)`: the human, or the
 *    person an agent works for. Nobody behind it (a machine, an agent with no
 *    person) is refused on every route here: `403 forbidden`.
 *  · **Every write needs a signed-in person.** An API token or an agent that
 *    could change who is in an organization would not be bounded by what it
 *    is: `403 session_required`.
 *  · A read needs `read` in the credential's `access`.
 *  · A credential bound to an organization sees that one only: another
 *    organization is `404`, the answer a non-member gets.
 *
 * A service caller is not touched: it keeps what it could do (it has its own
 * rules in each route).
 *
 * `auth.user_id` is replaced by that person's id, so the routes below read the
 * person without each remembering to ask.
 */
export function actingPerson(store: Store): MiddlewareHandler {
  return async (c: Context, next: Next) => {
    const auth = c.get('auth')
    const p = auth.principal
    if (auth.token_type === 'service') return next()

    const person = personOf(p)
    if (!person) throw new StoreError(403, 'forbidden', 'this credential acts for nobody who could do this')
    const reads = c.req.method === 'GET' || c.req.method === 'HEAD' || (c.req.method === 'POST' && READS_BY_POST.test(c.req.path))
    if (reads) {
      if (!mayRead(p)) throw new StoreError(403, 'forbidden', 'this credential may not read')
    } else if (!isSession(p)) {
      throw new StoreError(403, 'session_required', 'this needs a signed-in person; an API token or an agent cannot do it')
    }

    const ref = /\/orgs\/([^/]+)/.exec(c.req.path)?.[1]
    const row = ref ? await store.orgRowByRef(decodeURIComponent(ref)) : null
    if (p.org_id && ref) {
      const bound = await store.orgRowByRef(p.org_id)
      if (row && bound?.id !== row.id) throw new StoreError(404, 'not_found')
    }
    // A member's agent that this organization has not let in, or has suspended,
    // is refused at the door of every route of it: what it may read here is not a
    // way round the decision the PDP makes about it. Nothing is written for it.
    if (p.kind === 'agent' && row && (await store.roleOf(row.id, person))) {
      const act = actOf(p)
      const refusal = await store.agentRefusal(row.id, { agent_id: p.id, actor: p.actor, owner_id: person, ...(act ? { act } : {}) }, { record: false })
      if (refusal) throw new StoreError(403, refusal, refusal === 'agent_suspended' ? 'this agent is suspended in this organization' : 'this agent waits for approval in this organization')
    }

    c.set('auth', { ...auth, user_id: person })
    return next()
  }
}

/** The organization a bound credential is bound to, as an id; undefined when it is not bound. `''` when the binding names nothing. */
export async function boundOrgId(store: Store, c: Context): Promise<string | undefined> {
  const org = c.get('auth').principal.org_id
  return org ? ((await store.orgRowByRef(org))?.id ?? '') : undefined
}

/**
 * The bearer to pass on to another service on the caller's behalf: what the
 * request ran on (`realm_token`: after an API token was exchanged, the realm
 * token), never the raw header, so an API token goes no further than the first
 * service.
 */
export function forwardable(c: { req: { header: (k: string) => string | undefined } }): string {
  const realm = (c as unknown as { get(k: string): unknown }).get('realm_token')
  return typeof realm === 'string' && realm ? realm : (c.req.header('Authorization') ?? '').replace(/^Bearer\s+/i, '')
}
