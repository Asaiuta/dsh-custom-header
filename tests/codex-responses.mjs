/** Production plugin HTTP/turn regression checks; localhost and fake credentials only. */
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { apply, registerFetchMiddleware } from '../lib/index.js'

const originalFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
const listeners = {}
const disposers = []
const captured = []
const reply = 'event: fixture\ndata: {"unchanged":true}\n\n'
let passed = 0

async function server() {
  const instance = http.createServer(async (request, response) => {
    try {
      let text = ''
      for await (const chunk of request) text += chunk
      const entry = { path: request.url, headers: request.headers, body: JSON.parse(text) }
      captured.push(entry)
      response.writeHead(Number(request.headers['x-test-status'] || 200), {
        'content-type': request.headers['x-test-content-type'] || 'text/event-stream',
        ...(request.headers['x-test-reply-token'] ? { 'x-codex-turn-state': request.headers['x-test-reply-token'] } : {}),
      })
      response.end(reply)
    } catch (error) { response.destroy(error) }
  })
  instance.listen(0, '127.0.0.1')
  await once(instance, 'listening')
  return { instance, origin: `http://127.0.0.1:${instance.address().port}` }
}

function check(name, verify) {
  verify()
  passed++
  console.log(`ok ${name}`)
}
function start(sessionId, turn, seq) {
  listeners['session/event']({ id: sessionId }, { type: 'turn/start', data: { turn }, seq, time: 1700000000000 + seq })
}
function end(sessionId, turn) {
  listeners['session/event']({ id: sessionId }, { type: 'turn/end', data: { turn }, seq: 999, time: 1700000000999 })
}

const primary = await server()
const secondary = await server()
const origins = new Set([primary.origin, secondary.origin])
const sessionA = '01934821-373c-7000-8000-000000000001'
const sessionB = '01934821-373c-7000-8000-000000000002'
const payload = { model: 'gpt-5.1-codex', input: 'fixture', stream: true, reasoning: { effort: 'low' } }

try {
  disposers.push(registerFetchMiddleware({
    name: 'metadata-localhost-only', priority: -100,
    middleware({ input, init, next }) {
      assert(origins.has(new URL(input instanceof Request ? input.url : input.toString()).origin))
      return next(input, init)
    },
  }))
  apply({
    logger: { info() {}, warn() {}, error() {} },
    on(name, listener) { listeners[name] = listener }, provide() {}, inject() {}, fiber: {},
    effect(effect) { const dispose = effect(); if (typeof dispose === 'function') disposers.push(dispose) },
  }, { profile: 'codex_tui', providers: ['fixture', 'other-fixture'], codexResponses: true })

  async function send({ sessionId = sessionA, provider = 'fixture', headers = {}, body = payload, origin = primary.origin, pathname = '/v1/responses', signal, messages = [], purpose } = {}) {
    const before = captured.length
    const stream = listeners['llm/stream']({ provider, sessionId, messages, purpose }, () => (async function* () {
      const response = await fetch(`${origin}${pathname}`, {
        method: 'POST', body: JSON.stringify(body), headers, signal: signal || AbortSignal.timeout(5000),
      })
      assert.equal(await response.text(), reply, 'Middleware must not consume or reshape the response stream')
      yield { type: 'text-delta', index: 0, text: 'fixture' }
    })())
    for await (const _ of stream) { /* Use the real plugin wrapper for every iteration. */ }
    return captured.slice(before).find((entry) => entry.body.model === body.model && (entry.body.client_metadata?.session_id === sessionId || captured.length === before + 1))
  }

  const noTurn = await send({ headers: { 'x-test-reply-token': 'must-not-leak' } })
  const noTurnNext = await send()
  check('unknown turn emits only real session metadata and never reuses routing', () => {
    assert.equal(noTurn.body.client_metadata.session_id, sessionA)
    assert.equal(noTurn.body.client_metadata.thread_id, sessionA)
    assert.equal(noTurn.body.client_metadata.originator, 'codex-tui')
    assert.equal(noTurn.headers['x-codex-turn-metadata'], undefined)
    assert.equal(noTurnNext.headers['x-codex-turn-state'], undefined)
  })
  // Independent Codex 0.180.0 wire fixture; keep default CI independent of installed clients/artifacts.
  const nativeHeaders = {
    'x-codex-exclude': 'tools',
    'x-codex-exclude-stream-fields': 'delta.sequence_number,reasoning.added.encrypted_content',
  }
  check('exclusion defaults match the independent native capture; no false beta capability', () => {
    for (const name of ['x-codex-exclude', 'x-codex-exclude-stream-fields']) assert.equal(noTurn.headers[name], nativeHeaders[name])
    assert.equal(noTurn.headers['x-codex-beta-features'], undefined)
  })

  start(sessionA, 1, 10)
  const title = await send({ purpose: 'session-title', headers: { 'x-test-reply-token': 'auxiliary-route' } })
  const first = await send({ headers: { 'x-test-reply-token': 'route-first' } })
  const second = await send({ headers: { 'x-test-reply-token': 'route-later' }, messages: [{ role: 'user', id: 'steering-is-not-a-new-turn' }] })
  const third = await send()
  const firstMetadata = JSON.parse(first.headers['x-codex-turn-metadata'])
  const titleAfter = await send({ purpose: 'session-title' })
  check('auxiliary purpose calls neither inherit nor contaminate an active agent turn', () => {
    for (const entry of [title, titleAfter]) {
      assert.equal(entry.headers['x-codex-turn-metadata'], undefined)
      assert.equal(entry.headers['x-codex-turn-state'], undefined)
      assert.equal(entry.body.client_metadata.turn_id, undefined)
    }
    assert.equal(first.headers['x-codex-turn-state'], undefined)
  })
  check('real turn remains stable through tools/retry/steering and pins the first server token', () => {
    assert.match(firstMetadata.turn_id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(firstMetadata.turn_started_at_unix_ms, 1700000000010)
    assert.equal(firstMetadata.reasoning_effort, 'low')
    assert.deepEqual(JSON.parse(second.headers['x-codex-turn-metadata']), firstMetadata)
    assert.equal(first.headers['x-codex-turn-state'], undefined)
    assert.equal(second.headers['x-codex-turn-state'], 'route-first')
    assert.equal(third.headers['x-codex-turn-state'], 'route-first')
    assert.equal(first.body.client_metadata.turn_id, firstMetadata.turn_id)
    assert.equal(first.body.client_metadata['x-codex-turn-metadata'], first.headers['x-codex-turn-metadata'])
    for (const name of ['root_turn_id', 'window_id', 'context_window_id', 'installation_id', 'sandbox']) assert.equal(firstMetadata[name], undefined)
  })

  start(sessionB, 1, 11)
  const concurrent = await Promise.all([send(), send({ sessionId: sessionB, headers: { 'x-test-reply-token': 'route-b' } })])
  check('concurrent sessions do not share identity or routing', () => {
    const a = concurrent.find((entry) => entry.body.client_metadata.session_id === sessionA)
    const b = concurrent.find((entry) => entry.body.client_metadata.session_id === sessionB)
    assert.equal(a.headers['x-codex-turn-state'], 'route-first')
    assert.equal(b.headers['x-codex-turn-state'], undefined)
    assert.notEqual(a.body.client_metadata.turn_id, b.body.client_metadata.turn_id)
  })
  start(sessionA, 2, 20)
  const nextTurn = await send({ headers: { 'x-test-reply-token': 'route-new-turn' } })
  end(sessionA, 1)
  const afterStaleEnd = await send()
  check('new turn changes identity and routing; stale end cannot clear it', () => {
    assert.notEqual(nextTurn.body.client_metadata.turn_id, firstMetadata.turn_id)
    assert.equal(nextTurn.headers['x-codex-turn-state'], undefined)
    assert.equal(afterStaleEnd.headers['x-codex-turn-state'], 'route-new-turn')
  })
  end(sessionA, 2)
  listeners['session/disposed']({ id: sessionB })
  const ended = []
  for (const sessionId of [sessionA, sessionB]) ended.push(await send({ sessionId }))
  check('turn/end and session/disposed remove the live turn', () => {
    for (const entry of ended) {
      assert.equal(entry.headers['x-codex-turn-metadata'], undefined)
      assert.equal(entry.headers['x-codex-turn-state'], undefined)
    }
  })

  start(sessionA, 3, 30)
  const explicit = await send({
    body: { ...payload, prompt_cache_key: 'custom\n缓存', client_metadata: { turn_id: 'caller-turn', originator: 'caller-origin', custom: 'kept' } },
    headers: { 'session-id': 'caller-affinity', 'thread-id': 'caller-header', 'x-codex-turn-state': 'caller-route',
      'x-codex-exclude': 'caller-exclude', 'x-codex-exclude-stream-fields': 'caller-fields', accept: 'application/json',
      'x-test-reply-token': 'do-not-cache-explicit-route' },
  })
  const afterExplicit = await send()
  check('caller metadata/headers win; cache affinity is not session identity', () => {
    assert.equal(explicit.body.prompt_cache_key, 'custom\n缓存')
    assert.equal(explicit.body.client_metadata.session_id, sessionA)
    assert.equal(explicit.body.client_metadata.thread_id, sessionA)
    assert.equal(explicit.body.client_metadata.turn_id, 'caller-turn')
    assert.equal(explicit.body.client_metadata.originator, 'caller-origin')
    assert.equal(explicit.headers['session-id'], 'caller-affinity')
    assert.equal(explicit.headers['x-codex-exclude'], 'caller-exclude')
    assert.equal(explicit.headers.accept, 'application/json')
    assert.equal(afterExplicit.headers['x-codex-turn-state'], undefined)
  })
  const inherited = await send({ headers: { 'x-codex-turn-metadata': JSON.stringify({ session_id: 'upstream-session', thread_id: 'upstream-thread', turn_id: 'upstream-turn', root_turn_id: 'upstream-root', installation_id: 'upstream-install' }), 'x-codex-window-id': 'upstream-window' } })
  check('authentic caller turn metadata mirrors as a string map', () => {
    assert.equal(inherited.body.client_metadata.turn_id, 'upstream-turn')
    assert.equal(inherited.body.client_metadata.root_turn_id, 'upstream-root')
    assert.equal(inherited.body.client_metadata['x-codex-installation-id'], 'upstream-install')
    assert.equal(inherited.body.client_metadata['x-codex-window-id'], 'upstream-window')
    assert.equal(typeof inherited.body.client_metadata['x-codex-turn-metadata'], 'string')
  })
  const providedIdentity = await send({ headers: { 'x-codex-installation-id': 'provided-install', 'x-openai-subagent': 'provided-worker', 'x-codex-parent-thread-id': 'provided-parent' } })
  check('explicit installation and parent/subagent identities reach client metadata', () => {
    for (const name of ['x-codex-installation-id', 'x-openai-subagent', 'x-codex-parent-thread-id']) assert.equal(providedIdentity.body.client_metadata[name], providedIdentity.headers[name])
  })
  const explicitNull = await send({ body: { ...payload, client_metadata: null } })
  assert.equal(explicitNull.body.client_metadata, null)

  start(sessionA, 4, 40)
  const owned = await send({ headers: { authorization: 'Bearer fake-owner-a', 'x-test-reply-token': 'owner-a' } })
  const switched = await send({ headers: { authorization: 'Bearer fake-owner-b', 'x-test-reply-token': 'owner-b' } })
  const switchedBack = await send({ headers: { authorization: 'Bearer fake-owner-a' } })
  await send({ headers: { authorization: 'Bearer fake-owner-a', 'x-test-reply-token': 'primary-owner-route' } })
  const pinned = await send({ headers: { authorization: 'Bearer fake-owner-a' } })
  const otherEndpoint = await send({ origin: secondary.origin, headers: { authorization: 'Bearer fake-owner-a' } })
  const otherProvider = await send({ provider: 'other-fixture', headers: { authorization: 'Bearer fake-owner-a' } })
  const otherQuery = await send({ pathname: '/v1/responses?tenant=other', headers: { authorization: 'Bearer fake-owner-a' } })
  check('auth ownership changes, endpoints, query and providers isolate routing', () => {
    assert.equal(pinned.headers['x-codex-turn-state'], 'primary-owner-route')
    for (const entry of [owned, switched, switchedBack, otherEndpoint, otherProvider, otherQuery]) assert.equal(entry.headers['x-codex-turn-state'], undefined)
  })

  start(sessionA, 5, 50)
  await send({ headers: { 'x-test-status': '500', 'x-test-reply-token': 'error-token' } })
  const afterError = await send({ headers: { 'x-test-content-type': 'application/json', 'x-test-reply-token': 'json-token' } })
  const afterJson = await send()
  const beforeAbort = captured.length
  await assert.rejects(send({ signal: AbortSignal.abort() }), { name: 'AbortError' })
  check('error/non-SSE responses do not pin routing; cancellation reaches fetch', () => {
    assert.equal(afterError.headers['x-codex-turn-state'], undefined)
    assert.equal(afterJson.headers['x-codex-turn-state'], undefined)
    assert.equal(captured.length, beforeAbort)
  })
  const nonStreaming = await send({ body: { ...payload, stream: false } })
  assert.equal(nonStreaming.body.client_metadata, undefined)
  assert.equal(nonStreaming.headers['x-codex-exclude'], undefined)
  const unlisted = await send({ provider: 'unlisted' })
  assert.equal(unlisted.body.client_metadata, undefined)

  for (let index = 0; index < 257; index++) start(`bounded-${index}`, 1, index + 100)
  const evicted = await send({ sessionId: 'bounded-0' })
  const retained = await send({ sessionId: 'bounded-256' })
  check('active turn retention is bounded and evicts to unknown rather than inventing state', () => {
    assert.equal(evicted.headers['x-codex-turn-metadata'], undefined)
    assert(retained.headers['x-codex-turn-metadata'])
  })
  console.log(`\n${passed} Codex metadata/turn checks passed`)
} finally {
  for (const dispose of disposers.reverse()) dispose()
  Object.defineProperty(globalThis, 'fetch', originalFetch)
  for (const { instance } of [primary, secondary]) {
    instance.closeAllConnections()
    await new Promise((resolve) => instance.close(resolve))
  }
}
