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
 * Letting through must not hide that nobody is counting (0.20.1). An outage ends
 * by itself; a wrong address, a token the product refuses or an endpoint behind
 * the sign-in does not. So the two are told apart (`AdmissionState`), org tries
 * the address at boot (`watchAdmission`), and `/healthz` says what came last.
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

/**
 * What came of asking last. `unchecked`: not asked yet. `unavailable`: no answer, or
 * a 5xx; it may pass. `misconfigured`: an answer that stays the same until somebody
 * changes a setting, so no limit is applied until then.
 */
export type AdmissionState = 'unchecked' | 'ok' | 'unavailable' | 'misconfigured'
type Failure = { state: 'unavailable' | 'misconfigured'; why: string }
type Answer = { refusal?: Record<string, unknown>; failure?: Failure }

let last: AdmissionState = 'unchecked'
/** For `/healthz`; undefined when no product is asked. */
export const admissionState = (env: NodeJS.ProcessEnv = process.env): AdmissionState | undefined => (admissionOn(env) ? last : undefined)

/** Too busy or too slow, like a 5xx, is an outage. Any other 3xx or 4xx is an answer about the request, and the next one gets the same. */
const passes = (status: number) => status >= 500 || status === 408 || status === 429

const misconfigured = (why: string): Answer => ({ failure: { state: 'misconfigured', why } })
const byStatus = (status: number, why: string): Answer => ({ failure: { state: passes(status) ? 'unavailable' : 'misconfigured', why } })

async function send(q: Admission | typeof CHECK, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Answer> {
  const missing = admissionProblem(env)
  if (missing) return misconfigured(missing)
  let token: string
  try {
    token = await ownIdentity(env)!(env['ADMISSION_AUDIENCE'])
  } catch (err) {
    const { status, message } = err as { status?: number; message: string }
    // auth's own refusal (audience_not_allowed, invalid_client) stays; a 404 is a gateway with no auth behind it yet.
    return typeof status === 'number' && status !== 404 ? byStatus(status, message) : { failure: { state: 'unavailable', why: message } }
  }
  const res = await fetch(env['ADMISSION_URL']!, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(q),
    redirect: 'manual',
    signal,
  })
  if (res.status === 402) {
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
    return body?.['error'] === 'limit_reached' ? { refusal: body } : misconfigured('answered 402 without error "limit_reached"')
  }
  await res.body?.cancel().catch(() => undefined)
  if (res.ok) return {}
  // The check is no question a product has to know: "bad request" shows that it was let in and read.
  if (q === CHECK && (res.status === 400 || res.status === 422)) return {}
  return byStatus(res.status, `answered ${res.status}`)
}

/** One question with its deadline, which covers the token too. Never throws; remembers what came of it. */
async function ask(q: Admission | typeof CHECK, env: NodeJS.ProcessEnv): Promise<Answer> {
  const stop = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<Answer>((resolve) => {
    timer = setTimeout(() => {
      resolve({ failure: { state: 'unavailable', why: `no answer in ${ADMISSION_TIMEOUT_MS} ms` } })
      stop.abort()
    }, ADMISSION_TIMEOUT_MS)
  })
  const answer = await Promise.race([
    send(q, env, stop.signal).catch((err: unknown): Answer => ({ failure: { state: 'unavailable', why: (err as Error).message } })),
    deadline,
  ]).finally(() => clearTimeout(timer))
  last = answer.failure?.state ?? 'ok'
  return answer
}

const said = (f: Failure) =>
  f.state === 'misconfigured' ? `MISCONFIGURED, no limit is applied until this is fixed: ${f.why}` : f.why

/** Ask the product. Returns when the action may go on; throws its refusal (402, with its body) when not. */
export async function admit(q: Admission, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!admissionOn(env)) return
  const { refusal, failure } = await ask(q, env)
  if (failure) {
    console.error(`[org] admission: ${said(failure)}; ${q.action} goes on${q.org_id ? ` (org ${q.org_id})` : ''}`)
    return
  }
  if (!refusal) return
  const { message } = refusal
  throw Object.assign(
    new StoreError(402, 'limit_reached', typeof message === 'string' ? message : undefined),
    { details: refusal },
  )
}

/** Sent at boot, and about nobody: can org reach the product, and is it let in? Any answer but a refusal of the caller will do. */
const CHECK = { action: 'check' } as const

/**
 * Try the address, at boot and then less and less often until it works, and say
 * what is wrong once per change, not once per try. It goes on after a wrong
 * setting too: that may be put right on the product's side, with org running.
 */
export async function watchAdmission(opts: { env?: NodeJS.ProcessEnv; attempts?: number; delay_ms?: number; max_delay_ms?: number } = {}): Promise<void> {
  const env = opts.env ?? process.env
  if (!admissionOn(env)) return
  let delay = opts.delay_ms ?? 2_000
  let before: string | undefined
  for (let i = 1; i <= (opts.attempts ?? Infinity); i++) {
    const { failure } = await ask(CHECK, env)
    if (!failure) {
      console.log('[org] admission: the product answers')
      return
    }
    const line = `[org] admission: ${said(failure)}`
    if (line !== before) console.error(line)
    before = line
    await new Promise((r) => setTimeout(r, delay))
    delay = Math.min(delay * 2, opts.max_delay_ms ?? 300_000)
  }
}
