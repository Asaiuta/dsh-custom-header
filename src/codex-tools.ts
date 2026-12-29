/**
 * Transparent, request-side tool formatting for Codex Responses.
 *
 * Tool names, argument payloads and result text stay with the DSH tool that
 * owns them. This module only translates the envelope: DSH tool definitions
 * and native tool messages become Responses tools and input items. Existing
 * Responses items, namespaces and non-function tools pass through unchanged.
 * It does not rewrite response streams or execute tools.
 */

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Match the body boundary already used for streaming Codex Responses defaults. */
function isStreamingResponsesPayload(payload: unknown): payload is JsonRecord {
	if (!isRecord(payload)) return false
	return typeof payload.model === 'string' && payload.model.length > 0
		&& payload.stream === true && !('messages' in payload)
}

function normalizeFunctionTool(tool: unknown): unknown {
	if (!isRecord(tool)) return tool
	if (tool.type !== undefined && tool.type !== 'function') return tool
	const wrapped = tool.type === 'function' && isRecord(tool.function)
	const source = wrapped ? tool.function as JsonRecord : tool
	if (typeof source.name !== 'string' || source.name.length === 0) return tool
	if (!isRecord(source.parameters)) return tool
	if (!wrapped && tool.type === undefined && 'function' in tool) return tool

	const strict = typeof source.strict === 'boolean' ? source.strict : false
	const needsFormatting = wrapped || tool.type === undefined || typeof tool.strict !== 'boolean'
	if (!needsFormatting) return tool

	// Keep the original schema (including extension keywords) by reference.
	const normalized: JsonRecord = { ...source, type: 'function', strict }
	return normalized
}

function normalizeTools(tools: unknown): unknown {
	if (!Array.isArray(tools)) return tools
	let changed = false
	const normalized = tools.map((tool) => {
		const next = normalizeFunctionTool(tool)
		if (next !== tool) changed = true
		return next
	})
	return changed ? normalized : tools
}

/** DSH composites a provider call id and an optional Responses item id with `|`. */
function toolCallIdentity(raw: unknown): { callId: string; itemId?: string } | undefined {
	if (typeof raw !== 'string' || raw.length === 0) return undefined
	const separator = raw.indexOf('|')
	const callId = separator < 0 ? raw : raw.slice(0, separator)
	if (callId.length === 0) return undefined
	const itemId = separator < 0 ? undefined : raw.slice(separator + 1)
	return itemId !== undefined && /^fc_[A-Za-z0-9_-]+$/.test(itemId)
		? { callId, itemId }
		: { callId }
}

function toolArguments(raw: unknown): string | undefined {
	if (typeof raw === 'string') return raw
	if (isRecord(raw)) return JSON.stringify(raw)
	return undefined
}

/** Convert an ordinary DSH assistant content list (text and tool calls). */
function assistantToolMessage(item: JsonRecord): JsonRecord[] | undefined {
	if (!Array.isArray(item.content)) return undefined
	const output: JsonRecord[] = []
	let text: JsonRecord[] = []
	const flushText = () => {
		if (text.length === 0) return
		output.push({ type: 'message', role: 'assistant', content: text })
		text = []
	}
	for (const block of item.content) {
		if (!isRecord(block)) return undefined
		if (block.type === 'text' && typeof block.text === 'string') {
			text.push({ type: 'output_text', text: block.text })
			continue
		}
		// DSH reasoning blocks contain text but no encrypted signature. Replaying
		// them as synthetic reasoning items would lose the provider signature.
		if (block.type === 'reasoning') continue
		if (block.type !== 'tool-call') return undefined
		const identity = toolCallIdentity(block.id)
		const args = toolArguments(block.arguments)
		if (!identity || typeof block.name !== 'string' || block.name.length === 0 || args === undefined) return undefined
		flushText()
		output.push({
			type: 'function_call', ...(identity.itemId ? { id: identity.itemId } : {}),
			call_id: identity.callId, name: block.name, arguments: args,
		})
	}
	flushText()
	return output
}

function toolOutput(content: unknown): string | undefined {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return undefined
	const text: string[] = []
	for (const block of content) {
		if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') return undefined
		text.push(block.text)
	}
	return text.join('\n')
}

/** Convert text tool output without encoding DSH's error flag as output text. */
function toolResultMessage(item: JsonRecord): JsonRecord | undefined {
	const identity = toolCallIdentity(item.toolCallId)
	const output = toolOutput(item.content)
	if (!identity || output === undefined) return undefined
	return { type: 'function_call_output', call_id: identity.callId, output }
}

function normalizeInputItem(item: unknown): unknown {
	if (!isRecord(item) || item.type !== undefined) return item
	if (item.role === 'tool' && typeof item.toolCallId === 'string') {
		return toolResultMessage(item) ?? item
	}
	if (item.role === 'assistant' && Array.isArray(item.content)
		&& item.content.some((block) => isRecord(block) && block.type === 'tool-call')) {
		const converted = assistantToolMessage(item)
		// A malformed or unrecognized DSH message stays intact rather than losing blocks.
		if (converted && converted.length > 0) return converted
	}
	return item
}

/**
 * Format DSH function tools and native tool history for a Codex Responses
 * request. Returns the original payload when no supported shape is present.
 * Existing Responses records and all non-tool messages pass through unchanged.
 */
export function patchCodexToolCompatibility(payload: unknown): unknown {
	if (!isStreamingResponsesPayload(payload)) return payload
	const tools = normalizeTools(payload.tools)
	let input: unknown = payload.input
	let inputChanged = false
	if (Array.isArray(payload.input)) {
		const normalized = payload.input.flatMap((item) => {
			const next = normalizeInputItem(item)
			if (next === item) return [item]
			inputChanged = true
			return Array.isArray(next) ? next : [next]
		})
		if (inputChanged) input = normalized
	}
	if (tools === payload.tools && !inputChanged) return payload
	return { ...payload, ...(tools !== payload.tools ? { tools } : {}), ...(inputChanged ? { input } : {}) }
}
