import type { Context } from 'hono'
import { serviceCallers, serviceNotAllowed, type ServiceCallers } from '@baseworks/auth/service-callers'

/**
 * Which services may call which org route as themselves (workspace ADR 0013 D6),
 * decided here from this constant. org-service registers no manifest with
 * itself, so this is its own list, by route.
 *
 * Only the routes that let **any** service through until 0.18 are here. Routes
 * that already name their callers keep their own rule, unchanged and not
 * loosened: `/_/apps/register` (`mayRegisterApp`: only the app itself, or
 * `ORG_APP_REGISTRARS`), `/_/users/:id/sole-owner` and `/leave-all`
 * (`ORG_ACCOUNT_CALLERS`, iam), member writes (`ORG_MEMBERSHIP_WRITERS`), and
 * what an app's policy grants a service asking about itself (`verdict` on
 * `policy.services`, in the store): this only says whether the caller may ask.
 *
 * Callers found in their code on 2026-12-11 (names, not client ids; a realm maps
 * a client id that differs with `SERVICE_CALLERS=<name>:<client id>`):
 *
 * - `webhooks`: asks what an organization's read key may do, as itself
 *   (`webhooks-service/src/lib/org.ts`).
 * - `integrations`, `integrations-vault`: is this person a member
 *   (`integrations-service/src/membership.ts`, from its api and its vault).
 * - `flect`: the broker checks that a runtime token's scope is in its organization
 *   (`flect/packages/broker/src/service/runtime-wiring.ts`); it signs as `flect-api`,
 *   so a realm sets `SERVICE_CALLERS=flect:flect-api`.
 * - `product`: the realm's product backend, a role and not a name
 *   (`SERVICE_CALLERS=product:quillpath-api`, `product:clave-api`): quillpath's api
 *   asks a person's role (`apps/api/src/auth/realm-env.ts`); clave's one-time id
 *   migration lists every organization and asks roles (`apps/api/src/user-ids.ts`).
 *
 * An action with no `services` has no service caller today: every service call
 * to it is logged (stage 1) and refused under `ENFORCE_SERVICE_ACTIONS=1`.
 */
export const ORG_SERVICE_ACTIONS = {
  // GET /_/all-orgs (and /all-orgs, /v1/all-orgs)
  'org.list_all': { services: ['product'] },
  // GET /orgs/:ref
  'org.read': {},
  // GET /orgs/:orgRef/scopes/:ref
  'scope.read': { services: ['flect'] },
  // GET /authz/role, as a service (about whom it names, or itself)
  'authz.role': { services: ['integrations', 'integrations-vault', 'product'] },
  // POST /authz/check, as a service
  'authz.check': {},
  // POST /authz/permissions, as a service
  'authz.permissions': { services: ['webhooks'] },
  // GET /apps, GET /apps/:name/policies, as a service
  'app.read': {},
} as const

export type OrgServiceAction = keyof typeof ORG_SERVICE_ACTIONS

/** Built per check: the variables are read on each call (`SERVICE_CALLERS`, `ENFORCE_SERVICE_ACTIONS`). */
export const orgServiceCallers = (env: Record<string, string | undefined> = process.env, log?: (line: string) => void): ServiceCallers =>
  serviceCallers({ service: 'org', actions: ORG_SERVICE_ACTIONS, env, ...(log ? { log } : {}) })

/**
 * For a caller with a service token: may it call `action`? Stage 1 (0.18): a
 * call the constant does not name is allowed and logged (`service_call_not_listed`);
 * `ENFORCE_SERVICE_ACTIONS=1` refuses it. Returns the 403 to send, or null to go on.
 * A person, an agent or a key is not touched.
 */
export function refuseServiceCall(c: Context, action: OrgServiceAction, org_id?: string, callers: ServiceCallers = orgServiceCallers()): Response | null {
  const auth = c.get('auth') as { token_type?: string; user_id: string }
  if (auth.token_type !== 'service') return null
  const d = callers.check({ caller: auth.user_id, action, route: `${c.req.method} ${c.req.path}`, org_id })
  return d.allowed ? null : c.json(serviceNotAllowed(action), 403)
}
