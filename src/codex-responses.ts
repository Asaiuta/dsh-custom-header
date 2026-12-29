/**
 * Opt-in Codex HTTP Responses compatibility, above the existing transport.
 * Reference: openai/codex 1febf8ac6c58811497013493c99c1983bc0ab2e7,
 * codex-api/src/{common.rs,requests/headers.rs,endpoint/responses.rs}.
 * Explicit caller values win. Streams and credentials are not rewritten.
 * codexToolCompatibility opts into request-side tool formatting independently.
 */
import { createHash } from 'node:crypto'
import type { ResolvedCustomHeaderConfig } from './config.ts'
import type { CodexTurnScope } from './codex-turns.ts'
import type { FetchMiddleware } from './fetch-pipeline.ts'
import { bodyText } from './body-patch.ts'
import { patchCodexToolCompatibility } from './codex-tools.ts'
import { resolveProfileForUrl } from './profiles.ts'
import { providerOf, requestScope, sessionKeyOf } from './session-context.ts'
import { isCodexFallbackId, type GatewayClientProfileId } from './types.ts'

type JsonRecord = Record<string, unknown>

/** Preserve UUID session keys; map other DSH keys to stable UUIDv5 identifiers. */
export function codexSessionId(key: string | undefined): string | undefined {
	if (!key) return undefined
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
		return key.toLowerCase()
	}
	const namespace = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex')
	const bytes = createHash('sha1').update(namespace).update(`dsh-custom-header/codex/${key}`).digest().subarray(0, 16)
	bytes[6] = (bytes[6] & 0x0f) | 0x50
	bytes[8] = (bytes[8] & 0x3f) | 0x80
	const hex = bytes.toString('hex')
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Add shared Codex defaults only to an existing streaming Responses body. */
export function patchCodexResponsesPayload(payload: unknown, sessionId?: string): unknown {
	if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return payload
	const body = payload as JsonRecord
	if (typeof body.model !== 'string' || !body.model || body.stream !== true || 'messages' in body) return payload
	if (!Array.isArray(body.input) && typeof body.input !== 'string') return payload
	const next: JsonRecord = { ...body }
	if (next.store === undefined) next.store = false
	if (next.tools === undefined) next.tools = []
	if (next.tool_choice === undefined) next.tool_choice = 'auto'
	if (next.parallel_tool_calls === undefined) next.parallel_tool_calls = true
	if (next.include === undefined) {
		next.include = ['reasoning.encrypted_content']
	} else if (Array.isArray(next.include) && !next.include.includes('reasoning.encrypted_content')) {
		next.include = [...next.include, 'reasoning.encrypted_content']
	}
	if (next.prompt_cache_key === undefined && sessionId) next.prompt_cache_key = sessionId
	return next
}

/** Mirror only known string metadata; caller entries are never replaced. */
function patchClientMetadata(body: JsonRecord, headers: Headers, sessionId?: string, turnId?: string): void {
	const existing = body.client_metadata
	if (existing !== undefined && (typeof existing !== 'object' || existing === null || Array.isArray(existing))) return
	const metadata: JsonRecord = { ...(existing as JsonRecord | undefined) }
	const values: Record<string, string | undefined> = {
		originator: headers.get('originator') ?? undefined,
		session_id: sessionId,
		thread_id: sessionId,
		turn_id: turnId,
		'x-codex-window-id': headers.get('x-codex-window-id') ?? undefined,
		'x-codex-installation-id': headers.get('x-codex-installation-id') ?? undefined,
		'x-codex-parent-thread-id': headers.get('x-codex-parent-thread-id') ?? undefined,
		'x-openai-subagent': headers.get('x-openai-subagent') ?? undefined,
		'x-codex-turn-metadata': headers.get('x-codex-turn-metadata') ?? undefined,
	}
	// Advanced callers may already carry authentic upstream turn/installation metadata.
	try {
		const source: unknown = JSON.parse(headers.get('x-codex-turn-metadata') ?? 'null')
		if (typeof source === 'object' && source !== null && !Array.isArray(source)) {
			const fields = source as JsonRecord
			for (const key of ['turn_id', 'root_turn_id', 'parent_turn_id', 'session_id', 'thread_id']) {
				if (typeof fields[key] === 'string') values[key] = fields[key]
			}
			if (typeof fields.installation_id === 'string') values['x-codex-installation-id'] = fields.installation_id
		}
	} catch {
		// An explicitly supplied opaque header remains intact; no invented interpretation.
	}
	for (const [key, value] of Object.entries(values)) {
		if (value !== undefined && metadata[key] === undefined) metadata[key] = value
	}
	if (Object.keys(metadata).length > 0) body.client_metadata = metadata
}

/** Native HeaderValue insertion omits optional values that HTTP cannot represent. */
function setOptionalHeader(headers: Headers, name: string, value: string): void {
	if (headers.has(name)) return
	try { headers.set(name, value) } catch { /* Keep optional metadata out of invalid HTTP headers. */ }
}

/** Never turn Chat Completions, compact, non-streaming or unreadable bodies into Responses. */
export function createCodexResponsesMiddleware(
	getContext: () => { profile: GatewayClientProfileId; config: ResolvedCustomHeaderConfig },
): FetchMiddleware {
	return async ({ input, init, next }) => {
		const { profile, config } = getContext()
		if (!config.codexResponses && !config.codexToolCompatibility) return next(input, init)
		let url: URL
		try {
			url = new URL(input instanceof Request ? input.url : input.toString())
		} catch {
			return next(input, init)
		}
		const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
		if (method.toUpperCase() !== 'POST' || !url.pathname.endsWith('/responses')) return next(input, init)
		const resolved = resolveProfileForUrl(profile, url, config, sessionKeyOf(), providerOf())
		if (!resolved || !isCodexFallbackId(resolved.id)) return next(input, init)
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
		const encoding = headers.get('content-encoding')
		if (encoding && encoding.toLowerCase() !== 'identity') return next(input, init)
		const text = bodyText(init, input)
		if (text === null) return next(input, init)
		let payload: unknown
		try {
			payload = JSON.parse(text)
		} catch {
			return next(input, init)
		}
		const sessionId = codexSessionId(sessionKeyOf())
		const compat = config.codexToolCompatibility ? patchCodexToolCompatibility(payload) : payload
		const patched = config.codexResponses ? patchCodexResponsesPayload(compat, sessionId) : compat
		if (patched === payload) return next(input, init)
		const body = patched as JsonRecord
		let turn: CodexTurnScope | undefined
		let routeKey: string | undefined
		let owner: string | undefined
		let route: { owner: string; value?: string } | undefined
		let explicitTurnState = false
		if (config.codexResponses) {
			if (sessionId) {
				// Cache keys and real thread/session identity are independent in native Codex.
				setOptionalHeader(headers, 'session-id', sessionId)
				setOptionalHeader(headers, 'thread-id', sessionId)
				setOptionalHeader(headers, 'x-client-request-id', headers.get('thread-id') ?? sessionId)
			}
			turn = requestScope.getStore()?.turn
			setOptionalHeader(headers, 'x-codex-exclude', 'tools')
			setOptionalHeader(headers, 'x-codex-exclude-stream-fields', 'delta.sequence_number,reasoning.added.encrypted_content')
			const turnId = sessionId && turn
				? codexSessionId(`dsh-turn/${sessionId}/${turn.turn}/${turn.startSeq}`)
				: undefined
			if (turnId && turn) {
				setOptionalHeader(headers, 'x-codex-turn-metadata', JSON.stringify({
					session_id: sessionId, thread_id: sessionId,
					turn_id: turnId, turn_started_at_unix_ms: turn.startedAtMs, request_kind: 'turn',
					model: body.model,
					...(typeof body.reasoning === 'object' && body.reasoning !== null && !Array.isArray(body.reasoning)
						&& typeof (body.reasoning as JsonRecord).effort === 'string'
						? { reasoning_effort: (body.reasoning as JsonRecord).effort } : {}),
				}))
			}
			patchClientMetadata(body, headers, sessionId, turnId)
			if (!headers.has('accept')) headers.set('accept', 'text/event-stream')
		}
		if (body !== payload) headers.delete('content-length')
		if (body !== payload && !headers.has('content-type')) headers.set('content-type', 'application/json')

		// Pin the first server routing token to a real turn, endpoint and authentication owner.
		if (config.codexResponses) {
			routeKey = JSON.stringify([providerOf(), url.origin, url.pathname, url.search, headers.get('thread-id'), headers.get('session-id')])
			owner = createHash('sha256').update(JSON.stringify(
				['authorization', 'api-key', 'x-api-key', 'chatgpt-account-id'].map((name) => headers.get(name)),
			)).digest('hex')
			route = turn?.routing.get(routeKey)
			if (turn && (!route || route.owner !== owner)) {
				route = { owner }
				if (!turn.routing.has(routeKey) && turn.routing.size >= 16) turn.routing.delete(turn.routing.keys().next().value!)
				turn.routing.set(routeKey, route)
			}
			explicitTurnState = headers.has('x-codex-turn-state')
			if (route?.value) setOptionalHeader(headers, 'x-codex-turn-state', route.value)
		}
		const response = await next(input, { ...init, headers, body: JSON.stringify(patched) })
		const token = response.headers.get('x-codex-turn-state')
		if (config.codexResponses && turn && routeKey && route && !explicitTurnState && response.ok
			&& response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream'
			&& turn.routing.get(routeKey) === route && route.value === undefined && token && token.length <= 8192) {
			route.value = token
		}
		return response
	}
}
