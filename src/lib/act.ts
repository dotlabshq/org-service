import type { Principal } from '@baseworks/auth/principal'

/**
 * The connection behind an agent, when a realm token says the agent acts
 * through one (RFC 8693 `act`): a role agent such as `software@basri` working
 * over the OAuth grant of Claude Code, whose own agent is
 * `claude-code@basri`.
 *
 * `@baseworks/auth` 2.3.0 has no `act` on `Principal`, and the token that
 * carries one does not exist yet, so this is the one place that looks, and it
 * looks without trusting the shape: anything that is not an actor of an agent
 * is "no connection". When `@baseworks/auth` 2.4.0 gives `Principal.act` its
 * type, only this file changes. `sub`, the connection agent's id, is read if
 * the principal carries it; without it the actor string names the agent.
 */
export interface Act {
  id?: string
  actor: string
}

const AGENT_ACTOR = /^agent:[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/

export function actOf(p: Principal): Act | undefined {
  const raw = (p as { act?: unknown }).act
  if (!raw || typeof raw !== 'object') return undefined
  const { actor, sub, id } = raw as Record<string, unknown>
  if (typeof actor !== 'string' || !AGENT_ACTOR.test(actor)) return undefined
  const named = typeof sub === 'string' && sub ? sub : typeof id === 'string' && id ? id : undefined
  return { ...(named ? { id: named } : {}), actor }
}
