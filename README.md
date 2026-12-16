# org-service

Organisations, membership, the scope tree (`org → workspace → project → env`),
and the policy decision point that answers *may this user do this here?*

Identity is not this service's job. A realm token carries `sub` and `type` and
nothing else; **roles live here**, and a caller asks for them.

**In the local realm:** port 3006, published by the gateway at `/v1/org`.

**Where it stands (0.17.0, 2026-11-16; the layers as of 0.12.0).** org is on the workspace's
four-layer layout ([ADR 0003](../../docs/adr/0003-service-surfaces.md)) except
for the last, breaking step of the API move:

| Layer | State |
|---|---|
| **api** | Mounted under `/api`. The root and `/v1` mounts remain for callers that reach the service directly; they are removed in a later release |
| **ui** | **Pages under `/ui`, published at `/org`** (0.10.0): choose, create, members, invitations, accept an invitation, settings. A product links to them and writes no organization screen of its own — [Pages](#pages) |
| **cli** | `@baseworks/org/cli`, mounted by `bw` |
| **mcp** | None yet. Planned: `@baseworks/org/mcp`, tool definitions an application adds to its own MCP server |

Not built, and waiting on a decision: per-organization permission overrides
(the policy table is global per app today).
From the workspace root: `just start org` · `just logs org` · `just restart org`.
See the workspace [README](../../README.md) for the whole map and
[AGENTS.md](../../AGENTS.md) for the rules every service here follows.

## Using it from your app

### The typed client

```
npm i @baseworks/org
```

```ts
import { OrgClient } from '@baseworks/org'

const org = new OrgClient({
  base_url: 'https://example.com/v1/org',
  token: userToken,          // the realm token, forwarded as-is
})

const orgs = await org.listOrgs()          // the caller's own memberships
const acme = await org.getOrg('acme')      // 404 if they are not a member
```

Forward the **user's** token rather than acting as yourself. Membership and role
are then decided here, from the identity that actually made the request, and
your service does not have to reimplement the rules.

### Resolving the active organisation

A token deliberately carries no organisation. The pattern every consumer uses:

```ts
const memberships = await org.listOrgs()               // cache ~30s per token
const requested = req.header('X-Org-Id')               // the client's intent
const active = requested
  ? memberships.find((o) => o.id === requested || o.slug === requested)
  : memberships.length === 1 ? memberships[0] : undefined

if (!active) throw forbidden('not a member of that organisation')
```

The header is the client's *intent*, never authority. Verify it against
membership on every request; a cache of a minute is fine and a token that
carried the role would not be.

### Asking whether an action is allowed

```ts
const { allow } = await org.check({
  app: 'zone9', action: 'server.delete', scope_id: activeOrgId,
})
```

Deny by default: an action the app has not registered is refused. Register the
policy once at deploy:

```ts
await org.registerApp({
  name: 'zone9',
  actions: { 'server.delete': 'admin', 'server.create': 'member' },
})
```

### Inviting someone

```ts
await org.createInvitation('acme', { email: 'ada@example.com', role: 'member' })
const pending = await org.listInvitations('acme')          // owner/admin
```

The invitee, signed in as themselves:

```ts
const mine = await org.listMyInvitations()                 // enriched with orgSlug/orgName
await org.acceptInvitation(mine[0].id)                     // → Membership
```

Inviting is idempotent per email: inviting the same person twice leaves one
pending invitation, and inviting them at a different role re-issues rather than
editing, so the event log shows both decisions.

Acceptance is checked against the caller's own email, so an id seen in a log or
a forwarded message is not enough to join an organisation. A mismatch answers
`404`, not `403`, which would confirm the id is real.

### Acting as a service

A service that must add or remove members does so **as itself**, after being
named in `ORG_MEMBERSHIP_WRITERS`:

```bash
curl -sX POST https://example.com/v1/org/orgs/acme/members \
  -H "authorization: Bearer $SERVICE_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"user_id":"usr_1","role":"member"}'
```

If you find yourself wanting to act *as a user* — minting a token with their
subject so the write looks like theirs — stop. That is what this allowance
replaced. The audit trail should name the service, because the service is what
made the call.

## CLI

`@baseworks/org` ships commands any CLI can mount:

```ts
import { buildOrgCommand, addGlobalCommands } from '@baseworks/org/cli'

const deps = { http: orgHttp, ctx, appBase: APP_BASE, cliName: 'mycli' }
addGlobalCommands(program, deps)          // use · ls · ps
program.addCommand(buildOrgCommand(deps)) // org ls|create|get|update|delete
```

```
$ mycli org

  ID      SLUG     NAME     ROLE
  ──────  ───────  ───────  ──────
  cnw8jp  acme     Acme     owner

$ mycli use acme
✓ Active scope: acme
```

The active scope is stored client-side and sent per request. It selects, it does
not grant: this service checks membership every time.

## Field naming

Bodies are `snake_case` (ADR-043), request and response alike: `short_id`,
`user_id`, `created_at`. They match the underlying row names exactly, so the
serializers no longer rename anything and a field added to a projection reaches
the body on its own rather than waiting to be remembered.

Since 0.14.0 the same holds in code (workspace ADR 0003): properties of objects
and types, the auth object (`auth.user_id`, `auth.token_type`), Hono context
keys (`org_id`, `org_role`, `scope_id`, `request_id`, `realm_token`) and stored
event payloads. Local variables, functions and types keep TypeScript naming.

**This changed in `@baseworks/org` 1.0.0.** A consumer on 0.x reads `shortId`
and `organizationId`; both are gone.

### Event payloads are snake_case (0.14.0)

Payload fields are `snake_case` (`org_id`, `parent_id`, `short_id`, `is_default`,
`user_id`, `invited_by`, `min_role`, `deny_kinds`, `scope_id`, `actor_id`,
`on_behalf_of`, `credential_id`, `request_id`); event type names and stream types
are unchanged. History is not rewritten: events written by 0.13 and before keep
their camelCase payloads, and foldbase (the build with the snake_case fallback,
`fcbd79f`) reads a snake_case path from a camelCase payload when the snake_case
key is absent, so the projections fold both.

**Rollback.** A release that writes snake_case payloads must not be rolled back
to one that does not: 0.13 reads the newer events as NULL columns (`org_id`,
`user_id`, `min_role` …) until the next rebuild under 0.14. Roll forward.

### Every event says who acted (0.14.0)

Every write takes an `audit` (`auditOf(c, { org_id })` from `@baseworks/auth/hono`):
the event's `actor` is `user:<id>`, `agent:<name>@<handle>`,
`machine:<name>@<org id>` or `service:<name>`, `metadata.audit` is the envelope
(`kind`, `actor`, `actor_id`, `on_behalf_of`, `via`, `credential_id`, `client`,
`org_id`, `request_id`) and the correlation id is the request id. Before 0.14 the
actor was the acting person's id; for an agent's request that was the person,
not the agent. `invited_by` is still the person's id. A refused decision's event
is the *caller's* (who asked); its payload says whom the decision was about.
A service registering its manifest (`/_/apps/register`) is `service:<app>`.

### When a person removes their account (0.15.0)

Two internal routes, for **iam only** (a service token named in `ORG_ACCOUNT_CALLERS`,
default `iam`; nobody else, not even another service, and never from `/api`):

- `GET /_/users/:user_id/sole-owner` → `{ orgs: [{ id, slug }] }`: the organizations
  this person alone owns.
- `POST /_/users/:user_id/leave-all` `{ email? }` → `{ left, revoked }`: ends every
  membership (`MemberRemoved`, `reason: account_removed`) and revokes the pending
  invitations addressed to `email` (`InvitationRevoked`, same reason). Invitations the
  person sent stay. 409 `sole_owner` with `orgs`, writing nothing, while they are the
  only owner of one. Events are `service:iam`'s, with the envelope.

### Deprecated names (`@baseworks/org` 2.6.0)

The client keeps accepting, and `requireOrg` keeps setting, the camelCase
spellings so that billing, invoice, pay, catalog, stripe and ledger work
unchanged: `baseUrl`, `internalUrl`, `scopeHeader`, `ttlSeconds`, `maxEntries`,
`check`/`permissions` `{ scopeId, userId }`, the context keys `orgId`, `orgRole`,
`scopeId`, and `resolveOrgContext`'s `orgId`/`orgRole`/`scopeId` result and
`auth: { userId, tokenType, orgId }` input. They go when the last service has
moved. The CLI's saved context (`orgId`, `orgShort`, … in the user's config
file) is a stored file, not a data field of this service, and is not renamed.

A fix on the way: `PATCH …/workspaces/:ws` with `is_default` was accepted by the
route and dropped before the store (it read `isDefault`); it now takes effect.

## Configuration

| Variable | Meaning |
|---|---|
| `AUTH_JWKS_URI` | Realm key set, for verifying tokens |
| `AUTH_ISSUER` · `AUTH_AUDIENCE` | Expected `iss` / `aud`. Set both in production |
| `JWT_SECRET` | **Not read** (0.18, workspace ADR 0013) |
| `AUTH_URL` · `ORG_AUTH_CLIENT_ID` · `ORG_AUTH_CLIENT_SECRET` | auth-service's API and org's client there (default `org-service`): org's own tokens, for foldbase and iam's `/_/agents/of-users` |
| `SERVICE_PRIVATE_KEY` | org's key pair (EC P-256, PKCS#8 PEM or base64); with it the secret is not used. Needs `AUTH_ISSUER` |
| `SERVICE_CALLERS` | `<name>:<client id>,…`: which client ids a name (or the role `product`) covers, for the table below |
| `ENFORCE_SERVICE_ACTIONS` | `1`: refuse a service call `ORG_SERVICE_ACTIONS` does not name. Unset: allow and log |
| `ORG_MEMBERSHIP_WRITERS` | `svc-a,svc-b` — services that may write memberships. Empty means none |
| `ORG_APP_REGISTRARS` | `app:identity,app:identity` — the service identity allowed to register an app when it differs from the app's name |
| `ORG_ROLE_CACHE_SECONDS` | How long a role is remembered; default `10`, `0` turns it off |
| `ORG_ALLOW_SLUG_CHANGE` | `true` lets slugs be renamed. Only for a realm where nothing derives names from them |
| `ADMISSION_URL` · `ADMISSION_AUDIENCE` | A product asked before somebody takes a seat, and the audience of the token it is shown ([below](#asking-the-product-before-a-seat-is-taken-0200)). Unset: nobody is asked |
| `FOLDBASE_*` | Event store connection. `FOLDBASE_TOKEN` is **deprecated** (0.18; removed in 1.0): used when set, with one line at boot; without it the token comes from auth for audience `foldbase` |

### Service tokens: who may call what as itself (ADR 0013 D6)

Routes that name their callers keep their own rule, unchanged: `/_/apps/register`
(`mayRegisterApp`: the app itself, or `ORG_APP_REGISTRARS`), the account routes
(`ORG_ACCOUNT_CALLERS`, iam), member writes (`ORG_MEMBERSHIP_WRITERS`), and what an
app's policy grants a service asking about itself (`services` in the manifest).
The routes that let **any** service through are checked against
`ORG_SERVICE_ACTIONS` (`src/lib/service-callers.ts`):

| Route | Action | Named callers |
|---|---|---|
| `GET /_/all-orgs` | `org.list_all` | `product` (clave's id migration) |
| `GET /orgs/:ref` | `org.read` | none |
| `GET /orgs/:org/scopes/:ref` | `scope.read` | `flect` (the broker, client `flect-api`) |
| `GET /authz/role` | `authz.role` | `integrations`, `integrations-vault`, `product` (quillpath's api, clave) |
| `POST /authz/check` | `authz.check` | none |
| `POST /authz/permissions` | `authz.permissions` | `webhooks` (what a read key may do) |
| `GET /apps`, `/apps/:name/policies` | `app.read` | none |

`product` is a role, not a name: the realm's product backend. It matches only
the client ids the realm maps to it, `SERVICE_CALLERS=product:quillpath-api`
(several: repeat the entry), never a client called `product`. A name also
matches itself with `-service` added; another client id is mapped the same way
(`SERVICE_CALLERS=flect:flect-api`). In 0.18 a call the table does not name is
allowed and logged as one JSON line (`event: service_call_not_listed`);
`ENFORCE_SERVICE_ACTIONS=1` refuses it with `403 { error: forbidden, reason:
service_not_allowed }`. A person is never checked here.

## Endpoints

Full contract: [`openapi.yaml`](./openapi.yaml), served at `/api/openapi.yaml`
(published: `/v1/org/openapi.yaml`).

The API is mounted under **`/api`**. A gateway publishes it at `/v1/org/...`,
replacing the prefix, so `/api/orgs` in the service is
`https://<host>/v1/org/orgs` in public. The service never names `/v1` or its
own published path; the version belongs to the gateway.

```toml
# flect.toml
expose = [{ path = "/v1/org", to = "/api" }]
```

What is **not** under `/api`, on purpose:

- **`/_` — internal routes**, for other services on the same network:
  `POST /_/apps/register`, `GET /_/all-orgs`. No gateway rule ever maps
  anything to `/_`, so they cannot be reached from outside. The network is not
  the whole defence, so each also checks who is calling ([below](#apps-actions-and-who-may-do-what)).
- `GET /healthz` — at the root, for the platform: liveness, always 200 while running, `{ ok, service, ready }`, and
  `admission` where a product is asked ([below](#asking-the-product-before-a-seat-is-taken-0200)).
- `GET /readyz` — at the root: readiness, 503 `not_ready` (with `Retry-After`) until the projections are registered with
  foldbase. Until then every other route but discovery answers the same 503.
- Pages — under `/ui`, published at `/org` ([below](#pages)).

**Still served, and going away:** the same API at the root (`/orgs`,
`/authz/role`, ...) and under `/v1` (`/v1/orgs`). The product services, the
flect broker and clave call org on its own address and ask the root today; a
gateway that still strips `/v1/org` lands there too. Point a direct caller at
`<ORG_SERVICE_URL>/api` — the `@baseworks/org` client takes whatever base it is
given, so that is a configuration change, not a code change. The root and
`/v1` API mounts are removed once nothing uses them, and that release is the
breaking one.

## Apps, actions, and who may do what

Membership is one role per person per organization: `owner`, `admin`, `member`,
`viewer`. What that lets someone do **in a given product** is that product's own
rule set, and org-service is where it is kept and decided. Nothing is decided
in the product, and nothing in a token.

The model is the one Django uses, with other names:

| Django | Here |
|---|---|
| A permission (`app.delete_deal`), created from the app's models | An **action** (`deal.delete`), declared in the app's manifest |
| A group: a set of permissions | A **role**: owner, admin, member, viewer. (Custom roles per organization: clave #164) |
| `user.has_perm(...)`; code never names a group | `can(set, 'deal.delete')`; **code never names a role** |

### An app declares its actions

At boot it registers a manifest: every action it has, and what each asks for.

```ts
await org.registerApp({
  name: 'quillpath',
  origin: 'https://quillpath.example',
  actions: {
    'deal.read':         { min_role: 'viewer', access: 'read' },
    'deal.create':       'member',                                  // short for { min_role: 'member' }
    'deal.delete':       'admin',
    'suggestion.decide': { min_role: 'member', requires: 'person' },
    'apikey.create':     { min_role: 'admin',  requires: 'session' },
    'payment.record':    { min_role: 'owner',  services: ['stripe-service'] },
  },
})
```

| Field | Means | Default |
|---|---|---|
| `min_role` | The least role that may. Roles are ordered: viewer < member < admin < owner | required |
| `access` | `read` or `write`. A credential limited to `read` cannot do a `write` action | `write` |
| `requires` | `person`: a person's own credential, never an organization's key. `session`: a signed-in person, never any token | anyone |
| `services` | Service identities that may do it as themselves, with nobody behind the request | none |
| `deny_kinds` | Kinds of principal the action refuses whatever the role: `agent` (an agent working for a person) and/or `machine` (an organization's key). Reason `kind_not_allowed` | none |

**The manifest is the app's rule set.** Registering makes org-service's record
equal to it: a changed action is updated, a new one added, one that left the
manifest removed. Registering the same manifest twice writes nothing.

**An action nobody declared is refused**, for everyone, with `no_policy` — no
manifest at all, or not this action. What members may do is written
(`'deal.create': 'member'`), not assumed. Refusing is the safe way to be wrong:
an app whose registration failed at boot, or a new action someone forgot to
declare, is closed rather than quietly open to the whole organization.

### A service asks once, and looks the answer up

```ts
import { can } from '@baseworks/core/permissions'
import { permissionReader } from '@baseworks/org'
import { credentialKey } from '@baseworks/auth/principal'

const perms = permissionReader({ ttl_seconds: 30 })

// in a request, with the caller's own token on `org`:
// Key the memory on the CREDENTIAL, not the person: a session and a read-only
// token of the same person must not share an answer.
const key = `${credentialKey(c.get('auth').principal)}:${org_id}`
const set = await perms.read(key, () => org.permissions({ app: 'quillpath', scope_id: org_id }))
if (!can(set, 'deal.delete')) return c.json({ error: 'forbidden' }, 403)
```

`POST /authz/permissions { app, scope_id }` answers
`{ app, scope_id, role, permissions: [...] }`: every action of the app this
principal may do in that organization. org-service decided; the service holds
the answer for a few seconds and tests names against it. One call per person
and organization instead of one per action, and the same list tells a screen
which buttons to show. `POST /authz/check` is the same decision for one action,
with the reason when it is no: `no_policy`, `insufficient_role`,
`insufficient_scope`, `person_only`, `session_only`, `service_not_allowed`,
`kind_not_allowed`.

A service that cannot reach org-service refuses the request. `can(undefined, …)`
is `false` on purpose.

### Who the question is about

| Caller's token | The question is about |
|---|---|
| A person's (signed in) | That person, holding their session. They may not name somebody else or describe their credential (`403`) |
| A person's API token | That person, holding a **token** limited to its `access`: never a session, so a `requires: session` action refuses it |
| An agent's | Its **person** (`on_behalf_of`), holding a token, never a session, limited to its `access`. An agent with nobody behind it is nobody: role `none`, no permissions |
| A machine's (an organization's key) | The key: its `role`, in its one organization, as an `org_key` limited to its `access`. Without an `org_id` or a `role` it is nobody |
| A service's, with `user_id` | The person it is serving. `credential` says what they presented: `{ kind: 'token', scopes: ['read'] }` |
| A service's, with `credential.kind: 'org_key'` and `role` | An organization's key, acting with that role. Never a `person` or `session` action |
| A service's, with neither | The service itself: only the actions that name it in `services` |

**A credential bound to an organization** (`org_id` on the token) answers for
that one only; asked about another, by id, slug, short id or a scope in it, it is
nobody: role `none`, nothing allowed. `access: []` may neither read nor write; only
an absent `access` is no limit. The role cache is keyed by person and scope as
before; the narrowing is applied after it.

**A credential only limits.** A read-only token of an owner may read; nothing
lets a key do more than its scope, whatever its role. What a key *is* — whose,
which scopes — is iam-service's to say; the service that verified the key
passes that on, and org-service decides with it.

### Only the app itself registers

`POST /_/apps/register` takes a **service token whose identity is the app's
name**; a person's token, and another service's, get `403`. Otherwise one app
could lower another's bar, and so could anyone signed in. How the app gets that
identity:

1. The realm gives the service a name and a secret: in auth-service,
   `AUTH_SERVICE_CLIENTS=quillpath:<secret>`; the same secret in the service.
2. At boot the service asks auth-service for a token
   (`POST <auth>/api/service-token`, or `serviceToken()` from
   `@baseworks/auth/service-token`). It says `sub: quillpath, type: service`,
   lives at most an hour and is signed with the realm's key.
3. The service calls `registerApp` with it. org-service verifies the signature
   against the realm's published keys, as it does for any token; it does not
   call auth-service.

`ORG_APP_REGISTRARS=flect:flect-api` names the identity that speaks for an app
when the two are not spelled the same. **This check is only worth something in
a realm that signs with ES256** (`AUTH_SIGNING_KEY`): under the legacy shared
secret any holder can write itself a token with any `sub`. mTLS between
services (clave #163) will replace the token as the proof; the rule stays.

### org-service's own routes, and refused decisions (0.13)

`/orgs…`, `/invitations…` and `/apps…` act as the person behind the token
(`personOf(principal)`: the person, or whom an agent works for):

- **Every write needs a signed-in person** (`isSession`): an API token, the old
  `assistant` token or an agent gets `403 session_required`. An agent or a token
  must not be able to change who is in an organization.
- **Reads** need `read` in the credential's `access`, and a credential bound to
  one organization sees that one (another is `404`, as for a non-member); the
  list of "my organizations" is filtered to it.
- A **machine**, or an agent with nobody behind it, is `403 forbidden` on every
  one of them: a machine does not manage an organization through this API yet.
- **Service callers are unchanged.**
- The pages (`/ui`) call the API in-process with the person's session, and are
  unaffected.

Every refused `POST /authz/check` is recorded (`authz_denial` aggregate): who
(kind, actor, for whom, through what), what, where and why, once a minute for the
same asker, action, scope and reason. It does not slow or fail the answer.
`GET /orgs/:ref/denials?limit&after` lists them for an organization's owner or
admin who signed in, newest first, with a `next_cursor`.

### Agents in an organization (0.17.0)

iam says an agent exists and whose it is (`software@basri`); this service says
what it may do **here**. Added in 0.17.0, additive: with the default policy
nothing a caller sees changes except one line in the log per agent.

**The policy** is a setting of the organization, `agent_policy`:

| Value | A member's agent |
|---|---|
| `open` (default, never chosen = this) | works with its person's role. Nothing for anyone to do |
| `member` | works once an owner or admin allowed *this member's agents* (once), or approved that agent |
| `agent` | is `pending` until an owner or admin approves it |

Where approval is asked for (`member`, `agent`), an agent whose person is an **owner or admin** of the organization when it is first seen starts `approved`; a later demotion leaves it approved, and agents first seen after it start as the policy says.

Under every policy an owner or admin can **suspend one agent in this
organization**; it keeps working in others, and its person is not touched.

**The standing** of an agent in an organization is `seen | pending | approved |
suspended`. It is written **the first time this service is asked about the
agent** in that organization, as one `AgentSeen` event on a stream whose id is
derived from the pair, so it is one event per agent per organization, never one
per call, and two requests racing write it once. It is written by a question
about an agent **of a member** (a stranger's agent leaves nothing behind), and
only by the PDP (`/authz/check`, `/authz/permissions`, `/authz/role`), never by
a plain read. `approved` and `suspended` are decisions; `seen` and `pending`
only say what the policy made of the agent then, so changing the policy
changes every agent nobody decided on. An agent is `agent_id` = its iam id.

**Enforcement** is where permissions already are. An agent of a member that
the organization does not let work has role `none`; `/authz/check` refuses it
with `reason: agent_pending_approval` or `agent_suspended` (before anything
else, so a product can say what to do and not a bare 403), `/authz/permissions`
answers `role: none, permissions: [], reason`, and `/authz/role` answers
`{ role: "none", reason }`. The routes of this service itself (`/orgs/:ref/...`)
refuse such an agent with `403` and the same code as `error`, writing nothing.

**`act`.** A role agent working through a connection (`act` on the principal,
RFC 8693) is let through only if **both** it and the connection's own agent are
not suspended; the connection is held to nothing else (no approval of its own).
`act` is `Principal.act = { sub, actor }` from `@baseworks/auth` 2.4.0 (`src/lib/act.ts`); the connection's standing is keyed by `act.sub`, its iam id.

**Deciding** is for an owner or an admin **who signed in** (`isSession`): a
token, an agent, a machine or a service gets `403`, and every refusal writes
nothing.

| Route | |
|---|---|
| `GET /orgs/:ref/agents` | the policy, the agents seen (who, whose, first and last seen, state), the members whose agents are allowed. Owner or admin |
| `PUT /orgs/:ref/agent-policy { agent_policy }` | choose; `AgentPolicySet` on the organization's stream. The same choice again writes nothing |
| `POST /orgs/:ref/agents/:agentId/approve` | `AgentApproved`; also takes back a suspension. 404 for an agent never seen |
| `POST /orgs/:ref/agents/:agentId/suspend` | `AgentSuspended` |
| `POST` / `DELETE /orgs/:ref/members/:userId/agents` | `MemberAgentsAllowed` / `MemberAgentsDisallowed` (policy `member`); 404 for a non-member |

Every event carries `metadata.audit` like the rest: for a decision, the person
who made it; for `AgentSeen`, the agent's own request (its actor, `on_behalf_of`,
`credential_id`, `request_id`). **Last seen** is held in memory only (no event
per call), so after a restart it is the first sight until the agent is asked
about again. The Agents tab (`/org/<ref>/agents`) shows all of this with the
forms.

**What a product does with it.** `can()` already says no. `requireOrg` (`@baseworks/org/hono`) now answers `403 { error: 'agent_pending_approval' | 'agent_suspended', message }` instead of `forbidden` for such an agent, every other refusal unchanged. To tell the person
why from `permissions()`, read `reason` on the `permissions` answer (`PermissionSet.reason` in
`@baseworks/org` 2.8.0): `agent_pending_approval` means an owner or admin has
to approve the agent, `agent_suspended` that it was stopped here. A service that
asks as itself about a person (`user_id`) is asking about the person, not an
agent; forward the agent's own token to have the agent's standing applied.
Webhook events (`org.agent.pending`, `.approved`, `.suspended`) wait for
webhooks-service.

### Resolving people by name or email (0.17.0)

`POST /orgs/:ref/members/resolve { refs: string[] }` (at most 50), or, naming the
organization the way products do, `POST /members/resolve` with `org_id` in the
body, `X-Org-Id`, or the credential's binding. **Only this organization's
members** are candidates: an exact email, or a name, without regard to case.
Each ref answers `{ ref, result: "member", member }`, `{ result: "ambiguous",
candidates }` or `{ result: "none" }`, in order. A member of any role may ask,
and so may a member's agent or API token that may **read**; it is a read, so no
session is needed. A non-member gets 404; a machine, a service, or an agent that
cannot read gets 403; an agent the organization has not let in or has suspended
gets 403 with its code. When iam cannot say who the members are it answers `503
identity_unavailable`, never `none` for everybody.

### The directory, and resolving agents (0.17.1)

`GET /orgs/:ref/directory` → `{ members: [{ user_id, role, email?, name?, handle? }], agents: [{ agent_id, name, actor, owner_id, kind: 'role'|'client', standing }] }`,
for **every member** and a member's agent or API token that may read (not only owner/admin; a suspended or
waiting agent is turned away at the door like everywhere). `standing` is `seen | pending | approved | suspended`,
or `none` for an agent this organization has not seen. It only reads: nothing is stored, and approving stays with an
owner or admin on the Agents tab. Only this organization's members and **their** agents appear.

`members/resolve` also takes agent refs: `name@handle`, `agent:name@handle` (the handle must be a member's here) and a
bare name. Answers: `agent` (`{ agent_id, name, actor, owner_id, kind, standing }`), `ambiguous` (candidates; a bare name
several members' agents have), `none`, and **`unborn`** — the handle is a member's and the name is a valid role name
(`^[a-z][a-z0-9-]{0,31}$`) but the agent does not exist yet (iam creates it at its first use):
`{ name, owner_id, actor }` is what it will have, so work can be assigned before its first session. A bare name that is also a member's name or email resolves to the member, as before;
`mert@acme.test` is an email first. Another person's agent resolves only under that person's handle; another organization's
never does.

The agents and handles come from iam (`POST /_/agents/of-users`, iam 0.12.1), asked as org-service itself, so org needs a
service token (iam admits it through `IAM_AGENT_LOOKUP_CALLERS`, default `org-service`, so `ORG_AUTH_CLIENT_ID` must stay that name): `ORG_AUTH_CLIENT_SECRET` (an entry of auth's `AUTH_SERVICE_CLIENTS` for `ORG_AUTH_CLIENT_ID`, default
`org-service`) or `SERVICE_PRIVATE_KEY` (0.18), and `AUTH_URL`, besides `IAM_SERVICE_URL`. It stays org's own call rather
than the person's (ADR 0013 D6 would move it): iam lists a person's agents only to that person, so the person's token cannot
list a colleague's. A name its owner removed answers `none` with `reason: "agent_removed"` (iam lists them in `removed`; a bare name ignores them). Without the env, or with iam silent, the directory and any resolve
that must look at agents answer `503 identity_unavailable`, never an empty answer.

### The member list under a `bwt_` token

Reported: the member list is empty under a `bwt_` token. Found while building
0.17.0: this service lists every member under an exchanged API token (an agent's,
a person's, one bound to the organization), and asks iam for their names with the
**realm token**, never the `bwt_` (tests in `agents.test.ts` state it). What is
true and was silent is that the **names and emails** come from iam, and a list
whose iam call failed had none, with nothing in the log; `profilesFor` now logs
the status or error. A machine's `bwt_` (an organization key) is `403`, by design
(ADR 0004). `GET /orgs/:ref/members` for a *service* token is still `403` and is
the request `docs/requests/realm/2026-10-31-list-members-for-registered-app.md`;
a product that cannot forward the caller's token and falls back to its own
service identity gets nothing, and that is where "empty" is seen. Forward the
caller's realm token (`c.get('realm_token')`), or use `members/resolve`.

### Roles are remembered for a few seconds

The role behind every answer is kept in memory for `ORG_ROLE_CACHE_SECONDS`
(default `10`, `0` off) and forgotten at once on any membership change made
through the same instance. With several instances, a change made on one is seen
by the others within that many seconds; a service's own `permissionReader` adds
its `ttl_seconds` on top.

Not built: an organization changing an app's rules for itself, and custom roles
(clave #164). The rule set is per app, for every organization.

## Asking the product before a seat is taken (0.20.0)

Plan limits belong to the product; invitations are made here, through the API
and on the pages. With `ADMISSION_URL` set (the product's address, in full), org
asks it first:

| Before | `action` |
|---|---|
| `POST /orgs` | `create_org` |
| `POST /orgs/:ref/invitations` | `invite` |
| `POST /orgs/:ref/members` | `add_member`, or `change_role` for somebody who is in already |
| `PATCH /orgs/:ref/members/:userId` | `change_role` |

```jsonc
// POST $ADMISSION_URL, Authorization: Bearer <org's service token, aud = ADMISSION_AUDIENCE>
{
  "action": "invite",
  "org_id": "…",                                  // null for create_org
  "role": "member",                               // the role asked for; "owner" for create_org
  "from_role": null,                              // the role held already: the member's, or the pending invitation's
  "actor": { "user_id": "…", "actor": "…" },
  "owner": { "user_id": "…", "org_ids": ["…"] },  // the owner of longest standing (create_org: the creator), and all they own, oldest first
  "usage": {                                      // before the change; null for create_org
    "members":     { "owner": 1, "admin": 0, "member": 2, "viewer": 0 },
    "invitations": { "owner": 0, "admin": 0, "member": 1, "viewer": 0 }
  }
}
```

- **Only `402` with `error: "limit_reached"` refuses.** The status and body go to
  the caller as they are: `{ error, message, key, count, max, plan, billing_url }`.
  The pages show `message`, and link to `billing_url` when it is an https address.
- **Anything else lets the action through**: any other status (a `403` too), no
  token, no answer within 2 seconds. One log line says so. A product whose billing
  is down must not stop its customers' invitations.
- **A wrong setting is not an outage (0.20.1).** A 5xx, 408, 429 or no answer may
  pass: `unavailable`. Any other 3xx or 4xx (the token refused, the endpoint behind
  the sign-in, a wrong address), a missing setting, or an audience auth does not let
  org ask for stays until somebody fixes it, and until then **no limit is applied**:
  `misconfigured`, logged as `MISCONFIGURED`.
- **Tried at boot (0.20.1).** org sends `{ "action": "check" }` with its token, and again
  less and less often (2 seconds up to 5 minutes) until the product answers. It is about
  nobody; a 2xx, 400, 402 `limit_reached` or 422 all show that org was let in, so a product needs no code for it.
- **`GET /healthz` says the last result (0.20.1)** as `admission`: `unchecked`, `ok`,
  `unavailable` or `misconfigured`; absent without `ADMISSION_URL`. It stays 200 and
  `ok: true` either way: a realm's own checks should look at `admission`.
- Asked after the caller's own right was checked and before anything is written.
  Not asked when nothing changes (the same role, the same invitation again), nor
  when an invitation is accepted: its seat was counted when it was sent.
- org counts and judges nothing else: which roles are seats is the product's. There
  is no lock, so two requests at the same moment may pass a limit by one.

auth must let org ask for that audience: `AUTH_SERVICE_AUDIENCES=<audience>=org-service`.

## Pages

### Your invitations are on every page (0.16.0)

When the signed-in person has invitations waiting (the same data as `GET /api/invitations`,
read once per page render), every org page carries a line in its header: one invitation reads
"You're invited to <org> as <role>" with Accept and Decline; several read "You have N
invitations" and link to `/org/choose`; none, nothing. The Invitations tab has **To you**
(Accept/Decline, only when there are any) above **Sent by <org>** (what this organization
sent; its empty text says so). `/choose`, the accept page and the Invitations tab do not
repeat the header. Only a signed-in **session** sees or acts on them: an API token, an agent,
a key or a service is shown nothing, and the API refuses them (`accept`/`decline` answer 403 to a
service token as well as `session_required` to the others). Org names are escaped; no script.

Everything a person does with an organization, served by this service. **A
product does not write these screens; it links to them** on its own host, and
its gateway sends `/org/*` to this service's `/ui`:

```toml
# flect.toml
expose = [
  { path = "/org",    to = "/ui"  },
  { path = "/v1/org", to = "/api" },
]
```

| Published | Who | |
|---|---|---|
| `/org/choose` | anyone signed in | Their organizations and pending invitations; pick one, or create one |
| `/org/new` | anyone signed in | Create an organization; the creator is its owner |
| `/org/<ref>/members` | a member reads; owner or admin writes | Roles, removal. `<ref>` is the slug, id or short id |
| `/org/<ref>/invitations` | owner or admin | Invite by email and role, see what is pending, withdraw |
| `/org/invitations/<id>` | the invitee | Accept or decline |
| `/org/<ref>/agents` | owner or admin | What the organization asks of an agent, the agents it has seen, approve and suspend ([below](#agents-in-an-organization-0170)) |
| `/org/<ref>/settings` | owner or admin; delete is the owner's | Name; delete, by typing the address |

**Linking to them.** Add `returnTo` — a path, or an absolute URL on an origin
the realm publishes (`APP_PUBLIC_URL`, `ORG_RETURN_ORIGINS`):

- every page then shows **"← Back to <product>"** leading there, and the way
  back survives each tab and form;
- choosing, creating or joining an organization **returns to it with
  `org=<id>` added**, so the product can make that its active organization.
  Without `returnTo` the person lands on the members page instead.

`?lang=tr` and `?theme=dark` set the language (English, Turkish) and the theme
once; they are remembered in a cookie on the host (`bw_lang`, `bw_theme`) and
shared with auth-service's pages.

**How they work, which is also what they guarantee.**

- *A page is a client of this service's own API.* Each read and write goes
  through `/api` in-process with the person's token. The pages add no rule and
  can skip none: a hidden control is hidden for tidiness, and a form posted by
  hand is refused by the same check that refuses an API call.
- *The session is auth-service's.* Sign-in leaves the realm's identity token in
  the `oidc_token` cookie on the host; this service verifies it like any bearer.
  No token: off to `<ORG_AUTH_UI_URL>/login?returnTo=<this page>`. The service
  needs no address for auth-service, only the realm's keys it already has.
- *Writes are forms; there is no script.* The cookie is `SameSite=Lax`, so a
  form posted from another site arrives without it. Each write redirects back
  with `?ok=` or `?err=`, a code the page turns into a sentence and never echoes.
  A product's refusal (402) is drawn on the page itself, not redirected to.
- *One look with the sign-in page.* The frame, stylesheet, branding and the
  `returnTo` rule are `@baseworks/core/pages`, which auth-service uses too.

`new`, `choose` and `invitations` are page names, so an organization with one
of those slugs cannot be opened by slug here (its id still works).

| Variable | Meaning |
|---|---|
| `APP_PUBLIC_URL` | The origin the browser is on. Unset, links are root-relative |
| `ORG_UI_PATH` | Where the gateway publishes `/ui`; default `/org`. Standalone on a port: `/ui` |
| `ORG_AUTH_UI_URL` | auth-service's pages; default `/auth` on the same host |
| `ORG_RETURN_ORIGINS` | Extra origins `returnTo` may point at, comma-separated |
| `REALM_UI_NAME` · `_LOGO_URL` · `_HOME_URL` · `_TERMS_URL` · `_PRIVACY_URL` · `_ACCENT` | Branding, shared with auth-service's pages. `ORG_UI_*` overrides for this service alone |

## Rules worth knowing before you call it

**Absence is not disclosed.** An organisation you are not a member of answers
`404`, never `403`. A `403` confirms it exists, which turns a slug guess into a
membership oracle — whether a given company has an account here leaks one probe
at a time.

**A slug is permanent.** Hostnames, URLs and bookmarks are derived from it
downstream. Renaming breaks them silently, in another system, with nothing here
to show for it. Display names rename freely; a patch that moves both is refused
whole rather than half-applied.

**`/all-orgs` is service-only and must stay off the public gateway.** A wildcard
route that catches it puts a service token between the internet and the entire
customer list.

## Known gaps

- **Invitee endpoints need the caller's email.** A realm token deliberately
  carries none, so `GET /invitations` and accepting resolve it from
  iam-service (`IAM_SERVICE_URL`), or from an `email` claim if this realm's
  tokens have one. With neither, those two endpoints answer `409
  email_unavailable` rather than an empty list — "you have no invitations" would
  be a lie when the truth is "this service cannot tell".
- **No expiry on invitations.** A pending invitation stays valid until it is
  accepted, declined or revoked.
- **Agent standing:** `last_seen_at` is in memory (one process); a second instance shows its own. The role cache (`ORG_ROLE_CACHE_SECONDS`) is for people; an agent's standing is read on every decision (two small reads), so a suspension is effective on the next call on every instance.
- **No pagination.** `listOrgs`, `listMembers` and `/all-orgs` return
  everything. Fine at current sizes, not forever.

## An organisation always keeps an owner

Owner is the only role that can grant owner, so an organisation that loses its
last one is locked: nobody remaining can invite, promote, or delete it. Every
path that could do it answers `409 last_owner` — removing that member, changing
their role, and `POST /members`, which re-grades somebody who is already in and
would otherwise be the same act by another door.

The rule lives in the store rather than in the routes, because that is the one
place all three of them pass through.

## Who a member is

`GET /orgs/{ref}/members` carries `email` and `name` alongside the role. The
membership is what this service owns; the person is iam's, and copying an
address here would mean holding one that goes stale the moment somebody changes
it. So the two are joined on the way out, in one batch call to iam's
`/users/resolve` rather than one call per member.

It is an enrichment, never a requirement. Without `IAM_SERVICE_URL`, or with
iam unreachable, the list is the same list without the names — losing the roles
and the count because the names are unavailable would be the wrong trade.

## Development

```
pnpm dev     # tsx watch
pnpm test    # vitest, against a real foldbase
pnpm build
```

Build the image from the monorepo root:

```
podman build -f projects/org-service/Dockerfile.workspace -t org-service:<tag> .
```
