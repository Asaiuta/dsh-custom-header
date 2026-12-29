/**
 * Shared fetch pipeline, keyed for all cooperating DSH plugins.
 * Evolved from @aizigao/pi-fetch-pipeline v1.0.1 (MIT).
 *
 * Middleware registrations are live; each root request snapshots their order.
 * Each assigned fetch gets its own transport facade. A wrapper's captured older
 * facade delegates to that older transport without running middleware twice.
 * This preserves wrapper order across await, concurrency and final disposal.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export type FetchPipelineNext = (
	input: Parameters<typeof fetch>[0],
	init?: RequestInit,
) => Promise<Response>

export type FetchMiddleware = (args: {
	input: Parameters<typeof fetch>[0]
	init?: RequestInit
	next: FetchPipelineNext
}) => Promise<Response>

export type FetchMiddlewareRegistration = {
	name: string
	priority: number
	middleware: FetchMiddleware
}

export type FetchPipelineState = {
	getUnderlyingFetch: () => typeof fetch
	setUnderlyingFetch: (nextFetch: typeof fetch) => void
	middlewares: FetchMiddlewareRegistration[]
	installed: boolean
	patchedFetch?: typeof fetch
}

interface Transport {
	id: number
	fetch: typeof fetch
	call: typeof fetch
}

interface PipelineRuntime {
	version: 2
	current: Transport
	createTransport: (nextFetch: typeof fetch) => Transport
	scope: AsyncLocalStorage<Transport | undefined>
	original?: PropertyDescriptor
	get?: () => typeof fetch
	set?: (nextFetch: typeof fetch) => void
	assigned: boolean
	lostOwnership: boolean
}

interface ManagedPipelineState extends FetchPipelineState {
	runtime: PipelineRuntime
}

const FETCH_PIPELINE_KEY = Symbol.for('dsh-custom-header.fetch.pipeline.v1')
type GlobalWithPipeline = typeof globalThis & { [FETCH_PIPELINE_KEY]?: FetchPipelineState }

function getGlobal(): GlobalWithPipeline {
	return globalThis as GlobalWithPipeline
}

function createDispatcher(state: ManagedPipelineState, transport: Transport): typeof fetch {
	return async (input, init) => {
		const activeTransport = state.runtime.scope.getStore()
		if (activeTransport && activeTransport.id > transport.id) {
			// Calling a captured predecessor is transport delegation, not a new root request.
			return transport.call(input, init)
		}
		const ordered = [...state.middlewares].sort((a, b) => a.priority - b.priority)
		const callAt: (index: number, input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response> = (index, input, init) => {
			if (index === ordered.length) return transport.call(input, init)
			return ordered[index].middleware({
				input,
				init,
				next: (nextInput, nextInit) => callAt(index + 1, nextInput, nextInit),
			})
		}
		// A fresh request from a wrapper must not lend its transport marker to middleware.
		return state.runtime.scope.run(undefined, () => callAt(0, input, init))
	}
}

function createState(initialFetch: typeof fetch, target?: FetchPipelineState): ManagedPipelineState {
	const scope = new AsyncLocalStorage<Transport | undefined>()
	let sequence = 0
	const createTransport = (nextFetch: typeof fetch): Transport => {
		const transport: Transport = {
			id: ++sequence,
			fetch: nextFetch,
			call: (input, init) => scope.run(transport, () => nextFetch.call(globalThis, input, init)),
		}
		return transport
	}
	const runtime: PipelineRuntime = {
		version: 2,
		current: createTransport(initialFetch),
		createTransport,
		scope,
		assigned: false,
		lostOwnership: false,
	}
	// Closures must own the returned object, including an upgraded legacy state.
	const state = (target ?? {}) as ManagedPipelineState
	Object.assign(state, {
		runtime,
		getUnderlyingFetch: () => runtime.current.call,
		setUnderlyingFetch(nextFetch: typeof fetch) {
			if (nextFetch === state.patchedFetch) return
			if (typeof nextFetch !== 'function') throw new TypeError('fetch transport must be a function')
			runtime.current = createTransport(nextFetch)
			state.patchedFetch = createDispatcher(state, runtime.current)
			runtime.assigned = true
		},
		middlewares: [],
		installed: false,
		patchedFetch: undefined,
	})
	return state
}

export function ensureFetchPipeline(): FetchPipelineState {
	const global = getGlobal()
	const existing = global[FETCH_PIPELINE_KEY]
	if (existing) {
		if ((existing as ManagedPipelineState).runtime?.version === 2) return existing
		// Legacy accessors never saved their original descriptor or captured transport.
		// Reusing a live one would retain the very recursive closures being replaced.
		if (existing.installed || existing.middlewares.length > 0) {
			throw new Error('A legacy dsh-custom-header fetch pipeline is active; restart DSH before loading this version')
		}
		return createState(existing.getUnderlyingFetch(), existing)
	}
	const state = createState(globalThis.fetch)
	global[FETCH_PIPELINE_KEY] = state
	return state
}

function ownsDescriptor(state: ManagedPipelineState): boolean {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
	return descriptor?.configurable === true
		&& descriptor.enumerable === (state.runtime.original?.enumerable ?? true)
		&& descriptor.get === state.runtime.get
		&& descriptor.set === state.runtime.set
}

function uninstall(state: ManagedPipelineState): void {
	const runtime = state.runtime
	if (state.installed && ownsDescriptor(state)) {
		const original = runtime.original
		if (original) {
			const restored = 'value' in original && runtime.assigned
				? { ...original, value: runtime.current.fetch }
				: original
			Object.defineProperty(globalThis, 'fetch', restored)
		} else if (runtime.assigned) {
			Object.defineProperty(globalThis, 'fetch', {
				value: runtime.current.fetch, writable: true, enumerable: true, configurable: true,
			})
		} else {
			Reflect.deleteProperty(globalThis, 'fetch')
		}
	}
	state.installed = false
	runtime.assigned = false
	runtime.lostOwnership = false
	runtime.original = undefined
	runtime.get = undefined
	runtime.set = undefined
}

export function installFetchPipeline(): void {
	const state = ensureFetchPipeline() as ManagedPipelineState
	const runtime = state.runtime
	if (state.middlewares.length === 0) {
		uninstall(state)
		return
	}
	if (state.installed) {
		if (!ownsDescriptor(state)) {
			state.installed = false
			runtime.lostOwnership = true
		}
		return
	}
	if (runtime.lostOwnership) return
	const original = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
	if (original?.configurable === false) throw new TypeError('Cannot install middleware on a non-configurable fetch property')
	const currentFetch = globalThis.fetch
	if (typeof currentFetch !== 'function') throw new TypeError('fetch transport must be a function')
	// An explicit setUnderlyingFetch before first installation still owns the transport.
	if (!runtime.assigned) runtime.current = runtime.createTransport(currentFetch)
	state.patchedFetch = createDispatcher(state, runtime.current)
	const get = () => state.patchedFetch!
	const writable = original === undefined || ('value' in original ? original.writable !== false : original.set !== undefined)
	const set = writable ? (nextFetch: typeof fetch) => {
		if (nextFetch === state.patchedFetch) return
		if (typeof nextFetch !== 'function') throw new TypeError('fetch transport must be a function')
		original?.set?.call(globalThis, nextFetch)
		const effectiveFetch = original?.get ? original.get.call(globalThis) : nextFetch
		state.setUnderlyingFetch(effectiveFetch)
	} : undefined
	Object.defineProperty(globalThis, 'fetch', {
		configurable: true,
		enumerable: original?.enumerable ?? true,
		get,
		set,
	})
	runtime.original = original
	runtime.get = get
	runtime.set = set
	runtime.assigned = false
	state.installed = true
}

export function registerFetchMiddleware(registration: FetchMiddlewareRegistration): () => void {
	const state = ensureFetchPipeline()
	const owned = { ...registration }
	const index = state.middlewares.findIndex((entry) => entry.name === owned.name)
	const previous = index >= 0 ? state.middlewares[index] : undefined
	if (index >= 0) state.middlewares[index] = owned
	else state.middlewares.push(owned)
	try {
		installFetchPipeline()
	} catch (error) {
		if (previous) state.middlewares[index] = previous
		else state.middlewares.splice(state.middlewares.indexOf(owned), 1)
		throw error
	}
	return () => {
		// Only this exact registration is owned by this disposer.
		const index = state.middlewares.indexOf(owned)
		if (index < 0) return
		state.middlewares.splice(index, 1)
		installFetchPipeline()
	}
}
