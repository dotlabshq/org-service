# Security policy

Please report security issues privately through GitHub's
[Report a vulnerability](https://github.com/dotlabshq/org-service/security/advisories/new) on this
repository, or by email to **security@dotlabs.dev** (English or Turkish). Do not open a public issue.

- We acknowledge within 5 business days and send a first assessment within 15.
- We coordinate disclosure: by default 90 days, or when a fix is released if sooner.
- Good-faith research within this policy is welcome. Please do not degrade a running service, access
  other people's data beyond what is needed to show the issue, or use social engineering.
- Scope: this code, the `ghcr.io/dotlabshq/org-service` image and the `@baseworks/org` npm
  package. For someone else's deployment, report issues in the code, not in that deployment.
- There is no bug bounty; we credit reporters in the release notes if they wish.

## Supported versions

org-service (see `CHANGELOG.md`) and its client `@baseworks/org` (`clients/ts`) have their own version numbers.

| Version | Supported |
|---|---|
| org-service 0.18.x, the latest release | yes: fixes ship as a new patch release |
| org-service older than 0.18 | no: upgrade to the latest 0.18.x |
| `@baseworks/org` 2.9.x, the latest release | yes |
| `@baseworks/org` older than 2.9 | no |

Releases since `@baseworks/org` moved to trusted publishing carry npm provenance; check it with
`npm audit signatures`.
