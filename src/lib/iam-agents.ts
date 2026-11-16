import { serviceToken, type ServiceTokenSource } from '@baseworks/auth/service-token'

/**
 * The agents of some people, and their handles, from iam (`POST /_/agents/of-users`,
 * iam 0.12.1). The agent and whose it is belong to iam; this organization only
 * adds its standing. It is a service-to-service route, so org asks as itself:
 *
 *   IAM_SERVICE_URL          iam's API base (as for names)
 *   AUTH_URL                 auth-service's API, where org gets its own service token
 *   ORG_AUTH_CLIENT_ID       default `org-service`
 *   ORG_AUTH_CLIENT_SECRET   its secret (an entry of AUTH_SERVICE_CLIENTS); without it this is unavailable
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

let source: { key: string; token: ServiceTokenSource } | undefined

function tokenFor(env: NodeJS.ProcessEnv): ServiceTokenSource | undefined {
  const auth_url = env['AUTH_URL']
  const client_secret = env['ORG_AUTH_CLIENT_SECRET']
  const client_id = env['ORG_AUTH_CLIENT_ID'] ?? 'org-service'
  if (!auth_url || !client_secret) return undefined
  const key = `${auth_url}\u0000${client_id}\u0000${client_secret}`
  if (source?.key !== key) source = { key, token: serviceToken({ auth_url, client_id, client_secret }) }
  return source.token
}

/** Null when iam cannot say (not configured, refused, down): the caller decides what that means. Never throws. */
export async function agentsOfUsers(userIds: string[], env: NodeJS.ProcessEnv = process.env): Promise<AgentsOfUsers | null> {
  const base = env['IAM_SERVICE_URL']
  const token = tokenFor(env)
  if (!base || !token) return null
  if (userIds.length === 0) return { agents: [], handles: {}, removed: [] }
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/_/agents/of-users`, {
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
