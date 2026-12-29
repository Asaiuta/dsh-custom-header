/** Optional real DSH adapter / native Codex wire comparison; localhost and fake credentials only. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { loadPackedDshRuntime } from './packed-dsh-runtime.mjs'
import { createResponsesCaptureMock, redactRawHeaders } from './native-codex-capture.mjs'

const execute = promisify(execFile)
const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../artifacts/dsh-custom-header-codex-parity')
const marker = 'DSH_NATIVE_CODEX_ECHO_OK'
const originalFetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch')

function headersOf(request) {
  const headers = {}
  for (let index = 0; index < request.rawHeaders.length; index += 2) headers[request.rawHeaders[index].toLowerCase()] = request.rawHeaders[index + 1]
  return headers
}

function requestSummary(request) {
  const headers = headersOf(request)
  delete headers.host
  delete headers['content-length']
  return {
    round: request.index, headers, bodyKeys: Object.keys(request.json),
    inputKinds: request.json.input.map((item) => item.type || item.role),
    inputRoles: request.json.input.filter((item) => item.role).map((item) => item.role),
    tools: request.json.tools?.map((tool) => ({ type: tool.type, name: tool.name })),
    reasoning: request.json.reasoning, include: request.json.include,
    store: request.json.store, stream: request.json.stream, tool_choice: request.json.tool_choice,
    parallel_tool_calls: request.json.parallel_tool_calls, prompt_cache_key: request.json.prompt_cache_key,
    encoding: request.contentEncoding,
    clientMetadata: request.json.client_metadata,
  }
}

function compare(nativeRequest, dshRequest) {
  const native = requestSummary(nativeRequest)
  const dsh = requestSummary(dshRequest)
  const nativeNames = Object.keys(native.headers)
  const dshNames = Object.keys(dsh.headers)
  return {
    round: dshRequest.index,
    missingNativeHeaders: nativeNames.filter((name) => !dshNames.includes(name)),
    additionalDshHeaders: dshNames.filter((name) => !nativeNames.includes(name)),
    differingHeaders: nativeNames.filter((name) => dshNames.includes(name) && native.headers[name] !== dsh.headers[name])
      .map((name) => ({ name, native: native.headers[name], dsh: dsh.headers[name] })),
    missingNativeBodyFields: native.bodyKeys.filter((name) => !dsh.bodyKeys.includes(name)),
    additionalDshBodyFields: dsh.bodyKeys.filter((name) => !native.bodyKeys.includes(name)),
    missingNativeClientMetadataFields: Object.keys(native.clientMetadata || {}).filter((name) => !(name in (dsh.clientMetadata || {}))),
    clientMetadataIdentityMatches: Object.fromEntries(['originator', 'session_id', 'thread_id'].map((name) => [name, native.clientMetadata?.[name] === dsh.clientMetadata?.[name]])),
    scalarFieldMatches: Object.fromEntries(['store', 'stream', 'tool_choice', 'parallel_tool_calls', 'prompt_cache_key', 'include', 'reasoning']
      .map((name) => [name, JSON.stringify(native[name]) === JSON.stringify(dsh[name])])),
    nativeInputRoles: native.inputRoles, dshInputRoles: dsh.inputRoles,
    nativeTools: native.tools, dshTools: dsh.tools,
    nativeEncoding: native.encoding, dshEncoding: dsh.encoding,
  }
}

async function runAdapterCase(runtime, nativeRequests, nativeReplies, nativeReport, plugin, mode) {
  const provider = 'offline-dsh-capture'
  const sessionId = nativeRequests[0].json.prompt_cache_key
  const modelId = nativeRequests[0].json.model
  const functionTool = nativeRequests[0].json.tools.find((tool) => tool.name === nativeReport.actualTool.name)
  assert.equal(functionTool.type, 'function')
  const tool = { name: functionTool.name, description: functionTool.description, parameters: functionTool.parameters }
  const messages = nativeRequests[0].json.input.filter((item) => item.role === 'user').map((item) => ({
    role: 'user', content: [{ type: 'text', text: item.content.map((block) => block.text || '').join('\n') }],
  }))
  const system = nativeRequests[0].json.input.filter((item) => item.role === 'developer').map((item) => item.content.map((block) => block.text || '').join('\n')).join('\n\n')
  const mock = await createResponsesCaptureMock({
    replyForRequest: (_body, round) => nativeReplies[round - 1].item,
    sanitizeHeaders: redactRawHeaders, reasoningFixture: true,
  })
  mock.server.prependListener('request', (_request, response) => {
    response.setHeader('x-codex-turn-state', `offline-route-${mock.requests.length + 1}`)
  })
  const disposers = []
  const listeners = {}
  const chunks = []
  let adapter
  try {
    const api = runtime.openAIResponsesApi()
    const model = {
      type: 'chat', id: modelId, name: modelId, api: 'openai-responses', provider,
      baseUrl: mock.baseUrl, input: ['text'], reasoning: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 272000, maxTokens: 128000,
      compat: { supportsMaxOutputTokens: false, supportsLongCacheRetention: false },
    }
    const piProvider = {
      id: provider, name: 'Offline DSH capture', baseUrl: mock.baseUrl,
            auth: { apiKey: { name: 'Offline fixture key', resolve: async ({ credential }) => {
              assert.equal(credential?.key, 'sk-offline-dsh-fixture-not-a-credential')
              return { auth: { apiKey: credential.key }, source: 'offline fixture' }
            } } },
      getModels: () => [model],
      stream: (selected, context, options) => api.stream(selected, context, options),
      streamSimple: (selected, context, options) => api.streamSimple(selected, context, options),
    }
    const profile = {
      provider, piProvider, modelErrors: new Map(), configuredMaxTokens: new Map(),
      reasoning: 'low', transport: 'sse', streamIdleTimeoutMs: 15000, timeoutMs: 15000,
    }
    const profiles = new Map([[provider, profile]])
    adapter = new runtime.PiAiAdapter({
      profiles: () => profiles, resolveApiKey: async () => 'sk-offline-dsh-fixture-not-a-credential',
      auth: { credentials: { read: async () => undefined, write: async () => {}, delete: async () => {} }, authContext: { env: async () => undefined } },
    })
    disposers.push(plugin.registerFetchMiddleware({
      name: 'offline-loopback-only', priority: -100,
      middleware: ({ input, init, next }) => {
        const url = new URL(input instanceof Request ? input.url : input.toString())
        assert.equal(url.origin, mock.baseUrl, 'Parity harness refuses external requests')
        return next(input, init)
      },
    }))
    const nativeHeaders = headersOf(nativeRequests[0])
    const identityOverrides = mode.startsWith('measured-exec')
      ? { 'user-agent': nativeHeaders['user-agent'], originator: nativeHeaders.originator,
          ...(mode === 'measured-exec-http' ? { accept: 'text/event-stream' } : {}) }
      : {}
    plugin.apply({
      logger: { info() {}, warn() {}, error() {} },
      effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
      on(name, callback) { listeners[name] = callback }, provide() {}, inject() {}, fiber: {},
    }, {
      profile: mode === 'off' ? 'off' : 'codex_tui', providers: [provider],
      codexCliVersion: '0.180.0', codexResponses: mode !== 'off', extraHeaders: identityOverrides,
    })
    const prepared = await adapter.prepareCall(provider, modelId)
    const options = { provider, model: modelId, sessionId, system, messages, tools: [tool], signal: AbortSignal.timeout(20000) }
    async function drain(current) {
      const wrapped = listeners['llm/stream'](current, () => prepared.stream(current))
      const round = []
      for await (const chunk of wrapped) round.push(chunk)
      chunks.push(round)
      const finish = round.find((chunk) => chunk.type === 'finish')
      assert(finish && !['error', 'aborted'].includes(finish.reason.kind), JSON.stringify(finish))
      return { round, finish }
    }
    // Replay the verified public DSH session-event shape; this harness is still not a full agent loop.
    listeners['session/event']({ id: sessionId }, { type: 'turn/start', data: { turn: 1 }, seq: 1, time: 1700000000000 })
    const first = await drain(options)
    const call = first.round.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')?.block
    assert(call, 'Real DSH adapter did not decode the native function call SSE')
    assert.equal(call.name, tool.name)
    const args = JSON.parse(call.arguments)
    assert.equal(args.cmd, `echo ${marker}`, 'Only the observed harmless fixture command can run')
    const shell = process.platform === 'win32' ? process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe' : '/bin/sh'
    const echo = await execute(shell, process.platform === 'win32' ? ['/d', '/c', args.cmd] : ['-c', args.cmd], {
      cwd: path.dirname(fileURLToPath(import.meta.url)), timeout: 5000, maxBuffer: 65536, windowsHide: true,
    })
    assert(echo.stdout.includes(marker))
    const history = [...messages, {
      role: 'assistant', content: first.round.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block), source: { provider, model: modelId, replayState: first.finish.replayState },
    }, { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: echo.stdout }], isError: false }]
    const second = await drain({ ...options, messages: history })
    const final = second.round.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    assert.equal(final, nativeReplies[1].item.content[0].text)
    assert.equal(mock.error, undefined)
    assert.equal(mock.requests.length, 2)
    const wireOutput = mock.requests[1].json.input.find((item) => item.type === 'function_call_output')
    assert(wireOutput && JSON.stringify(wireOutput.output).includes(marker), 'DSH did not replay the actual echo result')
    assert.equal(wireOutput.call_id, nativeReport.toolOutput.call_id)
    const reasoningReplay = mock.requests[1].json.input.find((item) => item.type === 'reasoning')
    assert.equal(reasoningReplay?.encrypted_content, 'offline-encrypted-reasoning-fixture', 'Done-event ciphertext must survive added-event exclusion and real adapter history replay')
    if (mode !== 'off') {
      const added = mock.sseReplies[0].events.find((event) => event.type === 'response.output_item.added' && event.item.type === 'reasoning')
      assert.equal(added.item.encrypted_content, undefined)
      assert(mock.sseReplies[0].events.filter((event) => event.type.endsWith('.delta')).every((event) => event.sequence_number === undefined))
    }
    assert.equal(mock.requests[0].json.prompt_cache_key, mock.requests[1].json.prompt_cache_key)
    if (mode !== 'off') {
      const firstHeaders = headersOf(mock.requests[0])
      const secondHeaders = headersOf(mock.requests[1])
      for (const name of ['x-codex-exclude', 'x-codex-exclude-stream-fields']) assert.equal(firstHeaders[name], nativeHeaders[name])
      assert.equal(firstHeaders['x-codex-turn-state'], undefined)
      assert.equal(secondHeaders['x-codex-turn-state'], 'offline-route-1')
      const firstMetadata = mock.requests[0].json.client_metadata
      const secondMetadata = mock.requests[1].json.client_metadata
      assert.equal(firstMetadata.session_id, sessionId)
      assert.equal(firstMetadata.thread_id, sessionId)
      assert.equal(firstMetadata.turn_id, secondMetadata.turn_id)
      assert.equal(firstMetadata['x-codex-turn-metadata'], secondMetadata['x-codex-turn-metadata'])
      assert.equal(firstMetadata['x-codex-turn-metadata'], firstHeaders['x-codex-turn-metadata'])
    }
    listeners['session/event']({ id: sessionId }, { type: 'turn/end', data: { turn: 1 }, seq: 2, time: 1700000001000 })
    return {
      mode, status: 'passed', fixtureToolOnly: true, controlledReasoningExclusionReplay: true, finalText: final, toolCallId: call.id,
      requests: mock.requests, chunks, summaries: mock.requests.map(requestSummary),
      differences: mock.requests.map((request, index) => compare(nativeRequests[index], request)),
    }
  } finally {
    for (const dispose of disposers.reverse()) dispose()
    await mock.close()
    Object.defineProperty(globalThis, 'fetch', originalFetchDescriptor)
  }
}

export async function runDshCodexParity(asarPath = process.env.DSH_ASAR) {
  assert(asarPath, 'Set DSH_ASAR to the installed DSH app.asar; this optional test never installs software')
  const nativeRequests = JSON.parse(await readFile(path.join(directory, 'native-codex.wire-baseline.requests.json'), 'utf8'))
  const nativeReplies = JSON.parse(await readFile(path.join(directory, 'native-codex.wire-baseline.sse-replies.json'), 'utf8'))
  const nativeReport = JSON.parse(await readFile(path.join(directory, 'native-codex.wire-baseline.report.json'), 'utf8'))
  assert.equal(nativeReport.status, 'passed')
  assert.equal(nativeReport.scope, 'limited-wire-baseline')
  assert.equal(nativeReport.installedVersion, 'codex-cli 0.180.0')
  assert.equal(nativeRequests.length, 2)
  const plugin = await import('../lib/index.js')
  const runtime = await loadPackedDshRuntime(asarPath)
  try {
    const results = []
    for (const mode of ['off', 'codex-tui-compatible', 'measured-exec-identity', 'measured-exec-http']) {
      results.push(await runAdapterCase(runtime, nativeRequests, nativeReplies, nativeReport, plugin, mode))
    }
    await mkdir(directory, { recursive: true })
    for (const result of results) {
      await writeFile(path.join(directory, `dsh.${result.mode}.requests.json`), JSON.stringify(result.requests, null, 2) + '\n')
      await writeFile(path.join(directory, `dsh.${result.mode}.chunks.json`), JSON.stringify(result.chunks, null, 2) + '\n')
    }
    const report = {
      status: 'passed', nativeVersion: nativeReport.installedVersion, nativeEntry: headersOf(nativeRequests[0]).originator,
      nativeScope: nativeReport.scope, nativeFullFilesystemIsolation: nativeReport.fullFilesystemIsolation,
      adapterPackages: Object.fromEntries(runtime.packages),
      scope: 'installed-production-DSH-adapter-with-one-observed-fixture-tool',
      authenticDshAgentLoop: false, exactParity: false, configuredProviderOrAccountsModified: false,
      results: results.map(({ requests, chunks, ...result }) => result),
    }
    await writeFile(path.join(directory, 'dsh-parity.report.json'), JSON.stringify(report, null, 2) + '\n')
    console.log(JSON.stringify({
      status: report.status, exactParity: report.exactParity, nativeVersion: report.nativeVersion,
      nativeEntry: report.nativeEntry, dshAdapterVersion: report.adapterPackages['@deepseek-ai/dsh-llm-pi-ai'],
      piAiVersion: report.adapterPackages['@earendil-works/pi-ai'],
      cases: report.results.map((result) => ({ mode: result.mode, status: result.status,
        rounds: result.summaries.length, differences: result.differences.map(({ round, scalarFieldMatches, missingNativeHeaders, missingNativeBodyFields, missingNativeClientMetadataFields, clientMetadataIdentityMatches }) => ({ round, scalarFieldMatches, missingNativeHeaders, missingNativeBodyFields, missingNativeClientMetadataFields, clientMetadataIdentityMatches })) })),
      report: path.join(directory, 'dsh-parity.report.json'),
    }, null, 2))
    return report
  } finally { runtime.cleanup() }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length === 3 && process.argv[2] === '--run') await runDshCodexParity()
  else {
    console.log('Optional offline test: DSH_ASAR=/path/to/app.asar node tests/dsh-codex-parity.mjs --run')
    console.log('First generate the explicitly limited native wire baseline; uses installed DSH adapter, not a full agent loop.')
    if (process.argv.length > 2 && process.argv[2] !== '--help') process.exitCode = 1
  }
}
