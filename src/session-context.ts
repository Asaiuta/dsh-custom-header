/**
 * Per-agent-request context propagation.
 *
 * The fetch middleware sees the request URL, never the DSH
 * `GenerateOptions` that produced it. Two facts from `GenerateOptions`
 * matter at the fetch layer:
 *
 * - `sessionId` names the agent conversation. Real Codex / Claude Code keep
 *   session-scoped ids (`x-opencode-session`, `X-Claude-Code-Session-Id`) per
 *   conversation, so sharing one process-wide id across concurrent DSH agents
 *   would leak identity between sessions.
 * - `provider` is the registered provider route key (e.g. `anyrouter2`).
 *   Provider-scoped gating uses it as the single allowlist match.
 *
 * The `llm/stream` waterfall observer runs every iteration of the adapter's
 * stream inside `AsyncLocalStorage.run({ sessionKey, provider })`; since
 * adapters issue provider fetches while iterating, those fetches inherit the
 * context, and the fetch middlewares read it back via `getStore()`. Requests
 * outside the LLM seam (model discovery, etc.) have no store: no provider, so
 * nothing is touched.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { CodexTurnScope } from './codex-turns.ts'

/** What one agent stream iteration carries into its fetches. */
export interface RequestScope {
	/** DSH session key (String(sessionId), '' when absent). */
	sessionKey: string
	/** DSH provider route key (GenerateOptions.provider); absent outside llm/stream. */
	provider?: string
	/** Real live DSH turn, absent when its start was not observed. */
	turn?: CodexTurnScope
}

/** The active request scope; empty outside the plugin's llm/stream wrapper. */
export const requestScope = new AsyncLocalStorage<RequestScope>()

/** Current request's session key for the fetch middlewares. */
export function sessionKeyOf(): string | undefined {
	return requestScope.getStore()?.sessionKey
}

/** Current request's provider route key; undefined outside the LLM seam. */
export function providerOf(): string | undefined {
	return requestScope.getStore()?.provider
}
