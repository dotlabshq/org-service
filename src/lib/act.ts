import type { Principal } from '@baseworks/auth/principal'

/**
 * The connection behind an agent, when a realm token says the agent acts
 * through one (RFC 8693 `act`, `@baseworks/auth` 2.4.0): a role agent such as
 * `software@basri` working over the OAuth grant of Claude Code, whose own
 * agent is `claude-code@basri`. `id` is that agent's iam id (the token's
 * `act.sub`), which is what its standing is keyed by.
 */
export interface Act {
  id: string
  actor: string
}

export function actOf(p: Principal): Act | undefined {
  return p.act ? { id: p.act.sub, actor: p.act.actor } : undefined
}
