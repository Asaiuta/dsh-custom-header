/** Live DSH turn observations; restored log seeds are deliberately not inferred. */
export interface CodexTurnScope {
	turn: number
	startSeq: number
	startedAtMs: number
	/** First server routing value per provider/endpoint/affinity, owned by this turn. */
	routing: Map<string, { owner: string; value?: string }>
}

const MAX_ACTIVE_TURNS = 256

function sessionKey(session: unknown): string | undefined {
	if (typeof session !== 'object' || session === null || !('id' in session)) return undefined
	return typeof session.id === 'string' && session.id.length > 0 ? session.id : undefined
}

/** Observe the public post-commit session/event hook, without reading session storage. */
export function createCodexTurnTracker() {
	const active = new Map<string, CodexTurnScope>()
	return {
		observe(session: unknown, event: unknown): void {
			const key = sessionKey(session)
			if (!key || typeof event !== 'object' || event === null) return
			const record = event as { type?: unknown; data?: unknown; seq?: unknown; time?: unknown }
			if (record.type !== 'turn/start' && record.type !== 'turn/end') return
			if (typeof record.data !== 'object' || record.data === null || !('turn' in record.data)) return
			const turn = record.data.turn
			if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0) return
			if (record.type === 'turn/end') {
				if (active.get(key)?.turn === turn) active.delete(key)
				return
			}
			if (typeof record.seq !== 'number' || !Number.isSafeInteger(record.seq) || record.seq < 0) return
			if (typeof record.time !== 'number' || !Number.isSafeInteger(record.time) || record.time < 0) return
			if (active.get(key)?.startSeq === record.seq) return
			active.delete(key)
			if (active.size >= MAX_ACTIVE_TURNS) active.delete(active.keys().next().value!)
			active.set(key, { turn, startSeq: record.seq, startedAtMs: record.time, routing: new Map() })
		},
		current(key: string): CodexTurnScope | undefined {
			return active.get(key)
		},
		dispose(session: unknown): void {
			const key = sessionKey(session)
			if (key) active.delete(key)
		},
		clear(): void {
			active.clear()
		},
	}
}
