import { serviceBases } from '@baseworks/auth/gateway'
import { ownIdentity } from './own-identity.js'

/**
 * The agents of some people, and their handles, from iam (`POST /_/agents/of-users`,
 * iam 0.12.1). The agent and whose it is belong to iam; this organization only
 * adds its standing. It is a service-to-service route, so org asks as itself:
 *
 *   IAM_SERVICE_URL          iam's API base (as for names)
 *
 * and org's own identity (`lib/own-identity.ts`: `AUTH_URL`, `ORG_AUTH_CLIENT_ID`,
 * `SERVICE_PRIVATE_KEY` or `ORG_AUTH_CLIENT_SECRET`); without one this is unavailable.
 *
 * It stays a call as org-service, not as the person (ADR 0013 D6 would move it to
 * the person's token): iam's `/_/agents/of-users` answers services named in
 * `IAM_AGENT_LOOKUP_CALLERS` only, and the person's own `GET /api/agents` lists
 * their own agents, not a colleague's. iam names org-service as this route's caller.
 */
export interface IamAgent {
  id: string
  name: string
  actor: string
  owner_id: string
  owner_handle: string
  state: string
  kind: 'role' | 'client'
  created_at?: number
  last_used_at?: number | null
}

export interface AgentsOfUsers {
  agents: IamAgent[]
  handles: Record<string, string>
  /** Names their owners removed: iam does not create them again by first use. */
  removed: Array<{ owner_id: string; name: string }>
}

/** Null when iam cannot say (not configured, refused, down): the caller decides what that means. Never throws. */
export async function agentsOfUsers(userIds: string[], env: NodeJS.ProcessEnv = process.env): Promise<AgentsOfUsers | null> {
  const base = serviceBases('iam', env)?.internal
  let token: (() => Promise<string>) | null
  try { token = ownIdentity(env) } catch (err) {
    // A key without AUTH_ISSUER: said, and the list goes without agents, as when iam cannot say.
    console.error(`[org] no service identity for iam's /_/agents/of-users: ${(err as Error).message}`)
    return null
  }
  if (!base || !token) return null
  if (userIds.length === 0) return { agents: [], handles: {}, removed: [] }
  try {
    const res = await fetch(`${base}/agents/of-users`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ user_ids: [...new Set(userIds)] }),
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) {
      console.error(`[org] iam answered ${res.status} to /_/agents/of-users`)
      return null
    }
    const body = (await res.json()) as Partial<AgentsOfUsers>
    return { agents: Array.isArray(body.agents) ? body.agents : [], handles: body.handles && typeof body.handles === 'object' ? body.handles : {}, removed: Array.isArray(body.removed) ? body.removed : [] }
  } catch (err) {
    console.error(`[org] iam did not answer /_/agents/of-users (${(err as Error).name})`)
    return null
  }
}
