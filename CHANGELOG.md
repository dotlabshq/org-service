# Changelog

Releases before 0.17.2 are described in the README and the git history.

## 0.20.2

- The image upgrades busybox (CVE-2026-124747 in the base image's 1.38.0-r9).
- The node:22-alpine base image moves to digest `83d923b`.
- No change to the service.

## 0.20.1

A wrong admission setting let everything through and looked like an outage: a product whose endpoint had ended up
behind the user sign-in answered 401 to every question, and its limits were off unnoticed. What is let through is unchanged.

- **The log tells the two apart.** A refused token, a wrong address, a redirect or a missing setting is logged as
  `MISCONFIGURED, no limit is applied until this is fixed`; a 5xx, 408, 429 or no answer as before.
- **Tried at boot.** org sends `{ "action": "check" }` to `ADMISSION_URL` and repeats it less and less often until the
  product answers. A product needs no code for it: a 400 or 422 will do.
- **`/healthz` has `admission`** (`unchecked`, `ok`, `unavailable`, `misconfigured`) where `ADMISSION_URL` is set. It
  stays 200 and `ok: true`.

## 0.20.0

A product can refuse a seat (clave's plan limits). A minor: without `ADMISSION_URL` nothing changes.

- **`ADMISSION_URL`, `ADMISSION_AUDIENCE`.** Before an organization is created, somebody is invited or added, or a role
  changes, org asks the product with its own service token. Only a `402` with `error: "limit_reached"` refuses; its
  body goes to the caller unchanged. Any other answer, or none within 2 seconds, lets the action through with one log line.
  The request and its rules are in the README.
- **The pages show the refusal** (new organization, members, invitations), in English and Turkish, with a link to the
  plan when `billing_url` is https.
- To use it: auth needs `AUTH_SERVICE_AUDIENCES=<audience>=org-service`, and org an identity of its own
  (`SERVICE_PRIVATE_KEY` or `ORG_AUTH_CLIENT_SECRET`).

## 0.19.0

Workspace ADR 0014 and Flect RFC-0023: inside a realm a service is reached by its name. A minor: a
deployment that sets its addresses keeps working unchanged.

**Needs:** `@baseworks/auth` 3.1.0.

- **The image defaults the other services to their names**: `AUTH_SERVICE_URL=http://auth:3000`, `IAM_SERVICE_URL=http://iam:3000`, `FOLDBASE_SERVICE_URL=http://foldbase:3001`. In a compose file
  and in a Flect scope (RFC-0023) the service name is the host name, so a realm sets no addresses. Any of them
  can still be set; a value that is present but empty means that service is not there.
- **auth's settings have defaults** (from `@baseworks/auth` 3.1): `AUTH_URL` is `<AUTH_SERVICE_URL>/api`,
  `AUTH_JWKS_URI` is under it, `AUTH_ISSUER` is `APP_PUBLIC_URL`. Set `APP_PUBLIC_URL`, or the issuer is not
  checked (a warning at boot says so).
- **The image carries its public routes as Traefik labels** (`/org`, `/v1/org`), for a gateway that reads
  them from Docker. Flect ignores them; `expose` in `flect.toml` is as before.

- Tried locally in containers on 2026-12-14 with no address settings at all.

## 0.18.0

Workspace ADR 0013 step 3, stage 1: the foldbase token from auth, org's own identity by key pair or secret, service callers named per route. Nothing a running realm does stops working.

- **Identity.** org's own tokens come from `serviceIdentity()` (`@baseworks/auth/service-token`, `src/lib/own-identity.ts`): `SERVICE_PRIVATE_KEY` (a key pair, method B) when set, else `ORG_AUTH_CLIENT_SECRET` (client `ORG_AUTH_CLIENT_ID`, default `org-service`), one per process. iam's `/_/agents/of-users` is asked with it, as before. `JWT_SECRET` is read nowhere (it had already stopped verifying anything with `@baseworks/auth` 3.0).
- **foldbase token.** `FOLDBASE_TOKEN` still works, with one deprecation line at boot (removed in 1.0). Without it the token comes from auth for audience `foldbase` (auth: `AUTH_SERVICE_AUDIENCES=foldbase=…,org-service`). The tenant is unchanged (`FOLDBASE_TENANT`, `platform`).
- **Boot.** The projections are registered in the background with retries (1 s doubling to 30 s): the process no longer exits when foldbase or auth is not up. Until registered every route except discovery answers `503 not_ready` with `Retry-After`; `/healthz` stays 200 and says `ready`; `/readyz` is new. auth's `/service-token` reads only configuration, so org's boot waits on nothing that waits on org.
- **Service callers (ADR 0013 D6).** The routes that let any service through check the caller against `ORG_SERVICE_ACTIONS`: `org.list_all` (`/_/all-orgs`: `product`), `org.read` (`GET /orgs/:ref`: none), `scope.read` (`flect`), `authz.role` (`integrations`, `integrations-vault`, `product`), `authz.check` (none), `authz.permissions` (`webhooks`), `app.read` (none). Stage 1: an unnamed caller is allowed and logged (`service_call_not_listed`); `ENFORCE_SERVICE_ACTIONS=1` refuses it (403 `service_not_allowed`). `SERVICE_CALLERS=<name>:<client id>` maps names and the role `product`. `mayRegisterApp` / `ORG_APP_REGISTRARS`, `ORG_ACCOUNT_CALLERS`, `ORG_MEMBERSHIP_WRITERS` and the policy `verdict` on `services` are unchanged.
- **Typecheck clean.** `tsc --noEmit` had 14 errors from before this release; CI's typecheck would fail on them. `tsconfig.json` no longer sets `rootDir` (tsup builds; the tests import the client's sources), `forwardable()` takes any value with `req.header`, and three tests got their types right. No behaviour changes.
- **Client 2.10.0.** `@baseworks/org` also exports the `Credential` and `PermissionSet` types (org itself imports them).
- The members-directory call to iam for agents stays org's own call (D6 would move it to the person's token): iam lists a person's agents only to that person.
- Tests sign ES256 realm tokens through `@baseworks/auth/testing`.
- Needs: `@baseworks/auth` 3.0. Only without `FOLDBASE_TOKEN`: auth-service ≥ 2.9 with the `foldbase` audience for org-service, and foldbase 0.6.0 with JWKS. Only with `SERVICE_PRIVATE_KEY`: auth-service 2.10.

## 0.17.2

- Security: hono 4.13.24, @hono/node-server 1.19.19; advisories GHSA-h7mg-cq63-vhpq (RegExpRouter skips wildcard middleware), GHSA-4m76-xfj5-7975 (`mount()` bypass), GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-hxh3-vqpv-xpqv, GHSA-5r4p-p66f-jhc7, GHSA-3gg2-335m-rxc6 (hono); GHSA-jpvv-r467-5p4w (@hono/node-server, backslash as a path separator). No API change; a request whose path holds a raw backslash is now answered 400.
