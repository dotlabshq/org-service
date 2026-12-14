import { serviceIdentity, type ServiceTokens } from '@baseworks/auth/service-token'

/**
 * org-service's own identity at auth-service (workspace ADR 0013 D5), for the
 * calls it makes as itself: its foldbase token (`lib/foldbase.ts`) and iam's
 * `/_/agents/of-users` (`lib/iam-agents.ts`). One credential, any audience.
 *
 *   AUTH_URL                 auth-service's API, where org gets its tokens
 *   ORG_AUTH_CLIENT_ID       default `org-service`: its client id at auth
 *   SERVICE_PRIVATE_KEY      its key pair's private half (method B, ADR 0013 D4); with it the
 *                            secret below is not used. Needs AUTH_ISSUER.
 *   ORG_AUTH_CLIENT_SECRET   its secret (method A, an entry of AUTH_SERVICE_CLIENTS)
 *
 * null with no `AUTH_URL`, or with neither a key nor a secret: then org asks
 * nobody anything as itself (no agents on the members page; foldbase only
 * with `FOLDBASE_TOKEN`, or none).
 */
export const ORG_CLIENT_ID = 'org-service'

type Env = Record<string, string | undefined>

export function orgIdentity(env: Env = process.env, fetchImpl?: typeof fetch): ServiceTokens | null {
  return serviceIdentity({
    client_id: env['ORG_AUTH_CLIENT_ID'] || ORG_CLIENT_ID,
    client_secret: env['ORG_AUTH_CLIENT_SECRET'],
    env,
    expires_in: 300,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
}

let shared: { key: string; tokens: ServiceTokens | null } | undefined

/**
 * The process's one identity, built once per configuration: its tokens are
 * cached and renewed inside, so every caller shares them. Rebuilt when the
 * variables it reads change (tests change them between cases).
 */
export function ownIdentity(env: Env = process.env): ServiceTokens | null {
  const key = ['AUTH_URL', 'AUTH_ISSUER', 'APP_PUBLIC_URL', 'BASEWORKS_GATEWAY', 'ORG_AUTH_CLIENT_ID', 'ORG_AUTH_CLIENT_SECRET', 'SERVICE_PRIVATE_KEY'].map((k) => env[k] ?? '').join('\u0000')
  if (shared?.key !== key) shared = { key, tokens: orgIdentity(env) }
  return shared.tokens
}
