import type { Membership, Invitation, Organization, Role } from '@baseworks/org'
import { StoreError } from '../store.js'
import { ownIdentity } from './own-identity.js'

/**
 * A product's say before somebody takes a seat (0.20.0): plan limits live in the
 * product, invitations are made here, so org asks first.
 *
 *   ADMISSION_URL        the product's address, in full. Unset: nobody is asked.
 *   ADMISSION_AUDIENCE   the audience of the token org shows there
 *
 * and org's own identity (`lib/own-identity.ts`). **Only a 402 whose JSON says
 * `error: "limit_reached"` refuses.** Anything else (another status, a 403 too, no token, no answer in
 * two seconds) lets the action through, with one log line: a product whose
 * billing is down or misconfigured must not stop its customers' invitations.
 *
 * org sends what it knows (who holds which role, who owns what) and judges
 * nothing: which roles are seats and how many a plan has is the product's.
 * There is no lock: two requests at the same moment may both be let through.
 */
export interface Admission {
  action: 'invite' | 'add_member' | 'change_role' | 'create_org'
  /** null for `create_org`: there is none yet. */
  org_id: string | null
  /** The role asked for. */
  role: Role
  /** The role already held and counted in `usage`: the member's, or a pending invitation's. */
  from_role: Role | null
  actor: { user_id: string; actor: string }
  /** The owner of longest standing (for `create_org`, who creates it) and every organization that person owns, oldest first. */
  owner: { user_id: string; org_ids: string[] } | null
  /** Before the change. null for `create_org`. */
  usage: { members: RoleCounts; invitations: RoleCounts } | null
}
export type RoleCounts = Record<Role, number>

export const ADMISSION_TIMEOUT_MS = 2000

/** Is a product to be asked at all? Read per request; empty is unset. */
export const admissionOn = (env: NodeJS.ProcessEnv = process.env): boolean => !!env['ADMISSION_URL']

/** What is missing for the question to be asked, for the boot log; null when it is off or complete. */
export function admissionProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!admissionOn(env)) return null
  if (!env['ADMISSION_AUDIENCE']) return 'ADMISSION_AUDIENCE is not set'
  try {
    return ownIdentity(env) ? null : 'org has no service identity (AUTH_URL with SERVICE_PRIVATE_KEY or ORG_AUTH_CLIENT_SECRET)'
  } catch (err) {
    return (err as Error).message
  }
}

export function countRoles(rows: Array<Pick<Membership | Invitation, 'role'>>): RoleCounts {
  const n: RoleCounts = { owner: 0, admin: 0, member: 0, viewer: 0 }
  for (const r of rows) n[r.role] += 1
  return n
}

/** The organizations a person owns, oldest first. */
export const ownedIds = (orgs: Array<Organization & { role?: Role }>): string[] =>
  orgs.filter((o) => o.role === 'owner').sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1)).map((o) => o.id)

async function ask(q: Admission, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<{ refusal?: Record<string, unknown>; failed?: string }> {
  const missing = admissionProblem(env)
  if (missing) return { failed: missing }
  const token = await ownIdentity(env)!(env['ADMISSION_AUDIENCE'])
  const res = await fetch(env['ADMISSION_URL']!, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(q),
    redirect: 'manual',
    signal,
  })
  if (res.status !== 402) {
    await res.body?.cancel().catch(() => undefined)
    return res.ok ? {} : { failed: `answered ${res.status}` }
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
  return body?.['error'] === 'limit_reached' ? { refusal: body } : { failed: 'answered 402 without error "limit_reached"' }
}

/** Ask the product. Returns when the action may go on; throws its refusal (402, with its body) when not. */
export async function admit(q: Admission, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!admissionOn(env)) return
  const stop = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // The deadline covers the token too, not only the product's answer.
  const deadline = new Promise<{ failed: string }>((resolve) => {
    timer = setTimeout(() => { resolve({ failed: `no answer in ${ADMISSION_TIMEOUT_MS} ms` }); stop.abort() }, ADMISSION_TIMEOUT_MS)
  })
  const answer: { refusal?: Record<string, unknown>; failed?: string } = await Promise.race([
    ask(q, env, stop.signal).catch((err: unknown) => ({ failed: (err as Error).message })),
    deadline,
  ]).finally(() => clearTimeout(timer))

  if (answer.failed) {
    console.error(`[org] admission: ${answer.failed}; ${q.action} goes on${q.org_id ? ` (org ${q.org_id})` : ''}`)
    return
  }
  if (!answer.refusal) return
  const { message } = answer.refusal
  throw Object.assign(
    new StoreError(402, 'limit_reached', typeof message === 'string' ? message : undefined),
    { details: answer.refusal },
  )
}
