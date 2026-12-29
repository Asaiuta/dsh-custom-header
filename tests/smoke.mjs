/**
 * dsh-custom-header transport smoke test.
 *
 * Boots one local HTTP capture server and verifies the fetch pipeline
 * behaves like the pi extension's measured behavior, plus the provider-gate
 * rule (every profile — fixed ones included — is scoped to the providers
 * listed in `config.providers`):
 *   0. removed codex_official profile/fallback normalizes to auto/codex_tui;
 *      legacy gatewayHosts is dropped; providers defaults to []
 *   1. auto profile + listed provider: URL rewrite + Claude headers + body patch
 *   2. auto profile: Codex fallback preset on chat/completions
 *   3. opencode_zen fixed profile: per-request msg id, stable session id,
 *      X-Stainless fingerprint headers stripped
 *   4. unlisted provider / outside llm/stream scope: nothing touched
 *   5. off profile: nothing touched
 *   6. per-conversation session id isolation
 *   7. prefixed /v1/messages routes to the Claude profile
 *   8. codex_tui preset identity
 *   9. fixed profile: gated by providers exactly like auto
 *  10. opencode Zen free tier: the `bash`/`read` stubs are APPENDED to the
 *      caller's tools, never substituted for them (0.4.0 replaced the array,
 *      which left real sessions holding two stubs and no real tools)
 *  11. antigravity fixed profile: antigravity/hub UA + X-Goog-Api-Client +
 *      streaming Accept; x-goog-api-key / client-metadata /
 *      x-goog-user-project / X-Stainless-* stripped; version override without
 *      a known changelist omits the cl tail; provider gate applies
 *  12. empty providers = no-op even inside a provider scope
 *  13. the real apply() llm/stream wrapper carries options.provider into the
 *      fetch scope (end-to-end wiring, not just the ALS primitive)
 *
 * Usage: node tests/smoke.mjs
 *
 * Set SMOKE_LIB to a bundle path to test a build without touching `lib/`
 * (useful while a live desktop app watches the mounted plugin):
 *   esbuild src/index.ts --bundle --format=esm --platform=node --target=node22 \
 *     --external:@deepseek-ai/* --outfile=%TEMP%/dch-smoke/index.js
 *   set SMOKE_LIB=%TEMP%/dch-smoke/index.js && node tests/smoke.mjs
 */
import http from 'node:http'
import { pathToFileURL } from 'node:url'

// Save the pristine fetch before the pipeline patches globalThis (the
// pipeline's accessor replacement makes undici's teardown assert on exit).
const originalFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch')

// The plugin's request-scope singleton: the llm/stream wrapper runs adapter
// iterations inside it, and the fetch middlewares read it back. The smoke
// harness drives it directly around fetch to simulate that wrapper.
const libUrl = process.env.SMOKE_LIB
  ? pathToFileURL(process.env.SMOKE_LIB).href
  : new URL('../lib/index.js', import.meta.url).href

const {
  requestScope,
  registerFetchMiddleware,
  createUrlRewriteMiddleware,
  createHeaderStripMiddleware,
  createHeaderInjectMiddleware,
  createBodyPatchMiddleware,
  createCodexResponsesMiddleware,
  normalizeCustomHeaderConfig,
  rewriteOpencodeZenUrl,
  ZEN_TOOL_STUB,
  ZEN_BASH_TOOL_NAME,
  ZEN_READ_TOOL_NAME,
  apply,
} = await import(libUrl)

function startCaptureServer() {
  const captured = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      captured.push({ url: req.url, headers: req.headers, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, captured })
    })
  })
}

function configure(configOverrides) {
  const config = normalizeCustomHeaderConfig(configOverrides)
  const state = { profile: config.profile, config }
  registerFetchMiddleware({
    name: 't-url', priority: 5,
    middleware: createUrlRewriteMiddleware(() => ({ enabled: state.profile !== 'off', providers: state.config.providers, rewrites: state.config.urlRewrites })),
  })
  registerFetchMiddleware({
    name: 't-strip', priority: 6,
    middleware: createHeaderStripMiddleware(() => ({ profile: state.profile, config: state.config })),
  })
  registerFetchMiddleware({
    name: 't-inject', priority: 7,
    middleware: createHeaderInjectMiddleware(() => ({ profile: state.profile, config: state.config })),
  })
  registerFetchMiddleware({
    name: 't-body', priority: 8,
    middleware: createBodyPatchMiddleware(() => ({ profile: state.profile, config: state.config })),
  })
  registerFetchMiddleware({
    name: 't-codex', priority: 9,
    middleware: createCodexResponsesMiddleware(() => ({ profile: state.profile, config: state.config })),
  })
  return state
}

/** Run one simulated provider stream iteration (provider scope like llm/stream). */
const asProvider = (provider, fn, sessionKey = '') => requestScope.run({ sessionKey, provider }, fn)

let failures = 0
function check(name, cond, detail) {
  if (cond) {
    console.log(`  ok   ${name}`)
  } else {
    failures++
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const gated = await startCaptureServer()
const base = `http://127.0.0.1:${gated.port}`
// 'localhost' resolves to the same server but is a different hostname; kept
// to prove the gate is no longer host-based.
const off = `http://localhost:${gated.port}`

// ---- scenario 0: normalization ----
const defaults0 = normalizeCustomHeaderConfig({})
check('s0 default profile is auto', defaults0.profile === 'auto', defaults0.profile)
check('s0 default codex fallback is codex_tui', defaults0.codexFallback === 'codex_tui', defaults0.codexFallback)
check('s0 default providers is empty', Array.isArray(defaults0.providers) && defaults0.providers.length === 0, JSON.stringify(defaults0.providers))
const legacy0 = normalizeCustomHeaderConfig({ profile: 'codex_official', codexFallback: 'codex_official' })
check('s0 removed codex_official profile falls back to auto', legacy0.profile === 'auto', legacy0.profile)
check('s0 removed codex_official fallback falls back to codex_tui', legacy0.codexFallback === 'codex_tui', legacy0.codexFallback)
const dropped0 = normalizeCustomHeaderConfig({ gatewayHosts: ['127.0.0.1'] })
check('s0 legacy gatewayHosts no longer activates anything', dropped0.providers.length === 0 && dropped0.gatewayHosts === undefined, JSON.stringify(dropped0))
const clean0 = normalizeCustomHeaderConfig({ providers: [' anyrouter2 ', '', 42, 'keyruo'] })
check('s0 providers list trims and drops non-strings/empties', clean0.providers.join(',') === 'anyrouter2,keyruo', JSON.stringify(clean0.providers))

// ---- scenario 1: auto + anthropic messages + rewrite + body patch ----
configure({ profile: 'auto', providers: ['anyrouter2'], urlRewrites: { '/v1/messages': { appendQuery: 'beta=true' } } })
await asProvider('anyrouter2', () => fetch(`${base}/v1/messages?stream=true`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r1 = gated.captured.at(-1)
check('s1 url rewrite appended query', r1.url === '/v1/messages?stream=true&beta=true', r1.url)
check('s1 claude UA injected', String(r1.headers['user-agent']).startsWith('claude-cli/2.1.220'), r1.headers['user-agent'])
check('s1 X-Claude-Code-Session-Id present', /^[0-9a-f-]{36}$/.test(String(r1.headers['x-claude-code-session-id'])), r1.headers['x-claude-code-session-id'])
check('s1 anthropic-version injected', r1.headers['anthropic-version'] === '2023-06-01', String(r1.headers['anthropic-version']))
const body1 = JSON.parse(r1.body)
check('s1 body patched with system block', Array.isArray(body1.system) && body1.system[0].text.startsWith('You are a Claude agent'), JSON.stringify(body1.system))
check('s1 body patched with user_id', typeof body1.metadata?.user_id === 'string' && body1.metadata.user_id.includes('device_id'), body1.metadata?.user_id)

// ---- scenario 2: auto + codex fallback on chat completions ----
await asProvider('anyrouter2', () => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r2 = gated.captured.at(-1)
check('s2 codex UA injected (codex-tui fallback)', String(r2.headers['user-agent']) === 'codex-tui/0.147.0 (Windows 10.0.19045; x86_64) WindowsTerminal', r2.headers['user-agent'])
check('s2 originator injected', r2.headers['originator'] === 'codex-tui', String(r2.headers['originator']))
const body2 = JSON.parse(r2.body)
check('s2 body untouched (no metadata)', body2.metadata === undefined, JSON.stringify(body2.metadata))

// ---- scenario 3: opencode_zen fixed profile (per-request ids + strip) ----
configure({ profile: 'opencode_zen', providers: ['opencode'], opencodeVersion: '1.18.18' })
const zenHeaders = []
for (let i = 0; i < 2; i++) {
  await asProvider('opencode', () => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Stainless-Lang': 'js', 'X-Stainless-Runtime-Version': 'v26.3.0', 'accept-language': 'zh-CN' },
    body: JSON.stringify({ model: 'deepseek-v4', messages: [{ role: 'user', content: 'hi' }] }),
  }))
  zenHeaders.push(gated.captured.at(-1).headers)
}
check('s3 opencode UA injected', String(zenHeaders[0]['user-agent']).startsWith('opencode/1.18.18'), zenHeaders[0]['user-agent'])
check('s3 x-opencode-client injected', zenHeaders[0]['x-opencode-client'] === 'cli', zenHeaders[0]['x-opencode-client'])
check('s3 session id stable across requests', zenHeaders[0]['x-opencode-session'] === zenHeaders[1]['x-opencode-session'], `${zenHeaders[0]['x-opencode-session']} vs ${zenHeaders[1]['x-opencode-session']}`)
check('s3 request id regenerated per request', zenHeaders[0]['x-opencode-request'] !== zenHeaders[1]['x-opencode-request'], `${zenHeaders[0]['x-opencode-request']} vs ${zenHeaders[1]['x-opencode-request']}`)
check('s3 request id has opencode shape', /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(String(zenHeaders[0]['x-opencode-request'])), zenHeaders[0]['x-opencode-request'])
check('s3 stainless headers stripped', zenHeaders[0]['x-stainless-lang'] === undefined && zenHeaders[1]['x-stainless-runtime-version'] === undefined, JSON.stringify(zenHeaders[0]))
// Known limitation ported from the pi extension: Node's undici injects
// accept-language / sec-fetch-mode BELOW fetch — the extension layer cannot
// remove them (verified there too). Gateway checks rarely look at these.
if (zenHeaders[0]['accept-language'] !== undefined) {
  console.log('  note s3 accept-language is a known undici-injected residual (unremovable at fetch layer)')
}

// ---- scenario 4: provider gate — unlisted provider / no scope untouched ----
configure({ profile: 'auto', providers: ['anyrouter2'] })
await asProvider('anyrouter1', () => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r4a = gated.captured.at(-1)
check('s4 unlisted provider: no UA injection', !String(r4a.headers['user-agent'] ?? '').startsWith('codex_'), r4a.headers['user-agent'])
check('s4 unlisted provider: no originator', r4a.headers['originator'] === undefined, String(r4a.headers['originator']))
// same host, no llm/stream scope (model discovery / probe path)
await fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
})
const r4b = gated.captured.at(-1)
check('s4 outside scope: nothing touched', r4b.headers['originator'] === undefined && !String(r4b.headers['user-agent'] ?? '').startsWith('codex_'), r4b.headers['user-agent'])

// a different provider on a different hostname with the same listed id still
// matches — the gate is the provider key, not the request host
await asProvider('anyrouter2', () => fetch(`${off}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r4c = gated.captured.at(-1)
check('s4 listed provider matches regardless of hostname', r4c.headers['originator'] === 'codex-tui', String(r4c.headers['originator']))

// ---- scenario 5: off profile ----
configure({ profile: 'off', providers: ['anyrouter2'] })
await asProvider('anyrouter2', () => fetch(`${base}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r5 = gated.captured.at(-1)
check('s5 off profile: no rewrite', r5.url === '/v1/messages', r5.url)
check('s5 off profile: no claude UA', !String(r5.headers['user-agent'] ?? '').startsWith('claude-cli'), r5.headers['user-agent'])

// ---- scenario 6: per-conversation session id isolation ----------------
// Ported behavior must scope x-opencode-session per DSH conversation instead
// of sharing one process-wide id (pi is single-session; DSH is not).
configure({ profile: 'opencode_zen', providers: ['opencode'], opencodeVersion: '1.18.18' })
const sendZen = () =>
  fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4', messages: [{ role: 'user', content: 'hi' }] }),
  }).then(() => gated.captured.at(-1).headers['x-opencode-session'])

const sesDefault = await asProvider('opencode', sendZen)                          // '' session = 'default'
const sesA1 = await asProvider('opencode', sendZen, 'conv-a')                     // conversation A
const sesB = await asProvider('opencode', sendZen, 'conv-b')                      // conversation B
const sesA2 = await asProvider('opencode', sendZen, 'conv-a')                     // A again — stable
const sesDefault2 = await asProvider('opencode', sendZen)                         // default again — stable
check('s6 default session stable', sesDefault === sesDefault2, `${sesDefault} vs ${sesDefault2}`)
check('s6 A stable across requests', sesA1 === sesA2, `${sesA1} vs ${sesA2}`)
check('s6 A/B isolated', sesA1 !== sesB, `${sesA1} vs ${sesB}`)
check('s6 A differs from default', sesA1 !== sesDefault, `${sesA1} vs ${sesDefault}`)

// ---- scenario 7: anthropic protocol with a prefixed gateway path ------
// pi decides by model.api (path-independent); the fetch layer must recognize
// {baseUrl}/v1/messages prefixed routes the same way.
configure({ profile: 'auto', providers: ['anyrouter2'] })
await asProvider('anyrouter2', () => fetch(`${base}/proxy/anthropic/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r7 = gated.captured.at(-1)
check('s7 prefixed /v1/messages routes to Claude profile', String(r7.headers['user-agent']).startsWith('claude-cli/2.1.220'), r7.headers['user-agent'])
const body7 = JSON.parse(r7.body)
check('s7 prefixed path body patched', Array.isArray(body7.system) && body7.system.length >= 1, JSON.stringify(body7.system))

// ---- scenario 8: codex_tui preset (the TUI front-end's real identity) ----
// Interactive `codex` sessions send codex-tui/ UA + Originator: codex-tui
// (openai/codex is_first_party_originator whitelist + TUI client_name).
configure({ profile: 'codex_tui', providers: ['anyrouter2'] })
await asProvider('anyrouter2', () => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'deepseek-v4', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r8 = gated.captured.at(-1)
check('s8 codex-tui UA injected', String(r8.headers['user-agent']) === 'codex-tui/0.147.0 (Windows 10.0.19045; x86_64) WindowsTerminal', r8.headers['user-agent'])
check('s8 codex-tui originator', r8.headers['originator'] === 'codex-tui', String(r8.headers['originator']))

// ---- scenario 9: fixed profiles are provider-gated too ----------------
// Every profile — fixed ones included — goes through the same providers gate.
// A fixed profile must touch its listed provider and leave every other
// provider / out-of-scope request alone.
configure({ profile: 'claude_code_messages', providers: ['claude-route'] })
await asProvider('claude-route', () => fetch(`${base}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r9in = gated.captured.at(-1)
check('s9 fixed profile injects on listed provider', String(r9in.headers['user-agent']).startsWith('claude-cli/'), r9in.headers['user-agent'])

await asProvider('other-route', () => fetch(`${base}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r9out = gated.captured.at(-1)
check('s9 fixed profile untouched on unlisted provider', !String(r9out.headers['user-agent'] ?? '').startsWith('claude-cli'), r9out.headers['user-agent'])
const body9out = JSON.parse(r9out.body)
check('s9 no body patch on unlisted provider', body9out.system === undefined, JSON.stringify(body9out.system))

await fetch(`${base}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] }),
})
const r9plain = gated.captured.at(-1)
check('s9 fixed profile untouched outside llm/stream scope', !String(r9plain.headers['user-agent'] ?? '').startsWith('claude-cli'), r9plain.headers['user-agent'])

// ---- scenario 10: Zen free tier must APPEND, not substitute -------------
// The gate wants `bash` and `read` *offered*; it does not require them to be the
// only tools. 0.4.0 replaced the whole `tools` array with the two stubs, so a
// real session reached the model with two unusable tools and none of its own:
// models that guessed real names (`ops_bash`, `ff_read`) kept working, models
// that trusted the stub text refused the task outright, and a model that called
// the stub name got `unknown tool "bash"`.
const callerTools = [
  { type: 'function', function: { name: 'ops_bash', description: 'run commands', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
  { type: 'function', function: { name: 'ff_read', description: 'read source', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
]
configure({ profile: 'opencode_zen', providers: ['opencode'], opencodeZenFree: true })
await asProvider('opencode', () => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'deepseek-v4.1-flash-free', messages: [{ role: 'user', content: 'hi' }], tools: callerTools }),
}))
const body10 = JSON.parse(gated.captured.at(-1).body)
const names10 = body10.tools.map((t) => t.function.name)
check('s10 caller tools preserved', names10.includes('ops_bash') && names10.includes('ff_read'), names10.join(','))
check('s10 bash stub appended', names10.includes(ZEN_BASH_TOOL_NAME), names10.join(','))
check('s10 read stub appended', names10.includes(ZEN_READ_TOOL_NAME), names10.join(','))
check('s10 no duplicate tool names', new Set(names10).size === names10.length, names10.join(','))
check('s10 stream forced on', body10.stream === true, String(body10.stream))
const bash10 = body10.tools.find((t) => t.function.name === ZEN_BASH_TOOL_NAME)
check('s10 bash stub keeps its non-empty schema', bash10?.function?.parameters?.required?.[0] === 'command', JSON.stringify(bash10?.function?.parameters))
check('s10 stub description is the suppression text', bash10?.function?.description === ZEN_TOOL_STUB, String(bash10?.function?.description))

// a caller that already offers `read` keeps its own schema — no duplicate entry
await asProvider('opencode', () => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'deepseek-v4.1-flash-free',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'read', description: 'real reader', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }],
  }),
}))
const body10b = JSON.parse(gated.captured.at(-1).body)
const names10b = body10b.tools.map((t) => t.function.name)
check('s10b caller read not duplicated', names10b.filter((n) => n === 'read').length === 1, names10b.join(','))
check('s10b caller read schema wins', body10b.tools.find((t) => t.function.name === 'read').function.description === 'real reader', JSON.stringify(body10b.tools))
check('s10b bash still appended', names10b.includes(ZEN_BASH_TOOL_NAME), names10b.join(','))

// a paid model id is not a free one: the body must pass through untouched
await asProvider('opencode', () => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }], tools: callerTools }),
}))
const body10c = JSON.parse(gated.captured.at(-1).body)
check('s10c non-free model: tools untouched', body10c.tools.length === callerTools.length && !body10c.tools.some((t) => t.function.name === 'bash'), body10c.tools.map((t) => t.function.name).join(','))
check('s10c non-free model: stream untouched', body10c.stream === undefined, String(body10c.stream))

// the switch off: nothing runs, even for a free model id
configure({ profile: 'opencode_zen', providers: ['opencode'], opencodeZenFree: false })
await asProvider('opencode', () => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'deepseek-v4.1-flash-free', messages: [{ role: 'user', content: 'hi' }], tools: callerTools }),
}))
const body10d = JSON.parse(gated.captured.at(-1).body)
check('s10d opencodeZenFree off: tools untouched', body10d.tools.length === callerTools.length, body10d.tools.map((t) => t.function.name).join(','))

// pure URL rewrite (local capture cannot be opencode.ai; rule asserted directly)
const zenUrl = (p) => rewriteOpencodeZenUrl(new URL(`https://opencode.ai${p}`)).pathname
check('s10e /zen → /inference', zenUrl('/zen/v1/chat/completions') === '/inference/v1/chat/completions', zenUrl('/zen/v1/chat/completions'))
check('s10e /zen root → /inference root', zenUrl('/zen') === '/inference', zenUrl('/zen'))
check('s10e /zen/go left alone', zenUrl('/zen/go/v1/chat/completions') === '/zen/go/v1/chat/completions', zenUrl('/zen/go/v1/chat/completions'))
check('s10e other host left alone', rewriteOpencodeZenUrl(new URL('https://example.com/zen/v1/x')).href === 'https://example.com/zen/v1/x', 'example.com touched')
check('s10e non-zen path left alone', zenUrl('/v1/chat/completions') === '/v1/chat/completions', zenUrl('/v1/chat/completions'))

// ---- scenario 11: antigravity fixed profile ------------------------------
// Google Antigravity hub client identity: antigravity/hub UA + X-Goog-Api-Client
// + the streaming Accept, with the headers the /v1internal OAuth content
// requests must not carry (x-goog-api-key, client-metadata, x-goog-user-project)
// and the SDK fingerprints stripped.
configure({ profile: 'antigravity', providers: ['antigravity'] })
await asProvider('antigravity', () => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'X-Stainless-Lang': 'js',
    'x-goog-api-key': 'stale-key',
    'Client-Metadata': '{"ideType":"IDE_UNSPECIFIED"}',
    'x-goog-user-project': 'stale-project',
  },
  body: JSON.stringify({ model: 'gemini-3-pro', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r11 = gated.captured.at(-1)
check('s11 antigravity hub UA injected', String(r11.headers['user-agent']) === 'antigravity/hub/2.24.0 (aidev_client; os_type=windows; arch=amd64; cl=1000335682)', r11.headers['user-agent'])
check('s11 X-Goog-Api-Client injected', r11.headers['x-goog-api-client'] === 'gl-node/22.21.1', String(r11.headers['x-goog-api-client']))
check('s11 streaming Accept injected', r11.headers['accept'] === 'text/event-stream', String(r11.headers['accept']))
check('s11 x-goog-api-key stripped', r11.headers['x-goog-api-key'] === undefined, String(r11.headers['x-goog-api-key']))
check('s11 client-metadata stripped', r11.headers['client-metadata'] === undefined, String(r11.headers['client-metadata']))
check('s11 x-goog-user-project stripped', r11.headers['x-goog-user-project'] === undefined, String(r11.headers['x-goog-user-project']))
check('s11 stainless stripped', r11.headers['x-stainless-lang'] === undefined, String(r11.headers['x-stainless-lang']))
const body11 = JSON.parse(r11.body)
check('s11 body untouched (no metadata)', body11.metadata === undefined, JSON.stringify(body11.metadata))

// an overridden version with no known changelist omits the cl tail —
// the changelist is not derivable from the version, and fabricating one
// would be a string no real client ever sent.
configure({ profile: 'antigravity', providers: ['antigravity'], antigravityVersion: '2.30.1' })
await asProvider('antigravity', () => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'gemini-3-pro', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r11b = gated.captured.at(-1)
check('s11 version override honored', String(r11b.headers['user-agent']) === 'antigravity/hub/2.30.1 (aidev_client; os_type=windows; arch=amd64)', r11b.headers['user-agent'])

// fixed profile: provider gate applies like every other profile
await asProvider('another-provider', () => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'gemini-3-pro', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r11out = gated.captured.at(-1)
check('s11 untouched on unlisted provider', !String(r11out.headers['user-agent'] ?? '').startsWith('antigravity/'), r11out.headers['user-agent'])

// ---- scenario 12: empty providers is a safe no-op -----------------------
configure({ profile: 'auto', providers: [] })
await asProvider('anyrouter2', () => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
}))
const r12 = gated.captured.at(-1)
check('s12 empty providers: nothing injected', r12.headers['originator'] === undefined && !String(r12.headers['user-agent'] ?? '').startsWith('codex_'), r12.headers['user-agent'])

// ---- scenario 13: real apply() carries llm/stream options.provider ------
// The gate depends entirely on the plugin's own llm/stream wrapper binding
// `options.provider` into the request scope; assert that wiring end-to-end
// instead of only the ALS primitive above.
configure({ profile: 'off' }) // neutralize the t-* harness middlewares
const listeners = {}
const services = {}
const disposers = []
const fakeCtx = {
  logger: { info() {}, warn() {}, error() {} },
  on(event, fn) { listeners[event] = fn },
  effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
  provide(name, service) { services[name] = service },
  inject() {},
  get() { return undefined },
  fiber: { state: 1 },
}
apply(fakeCtx, { profile: 'auto', providers: ['anyrouter2'] })
const streamListener = listeners['llm/stream']
check('s13 apply registers llm/stream listener', typeof streamListener === 'function', typeof streamListener)
check('s13 apply provides service', typeof services.dshCustomHeader?.status === 'function', Object.keys(services).join(','))

const streamOnce = async (provider) => {
  const source = async function* () {
    await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] }),
    })
    yield { type: 'text', text: 'ok' }
  }
  const wrapped = streamListener({ provider, model: 'claude-sonnet-4-5', sessionId: 'sess-e2e', messages: [] }, () => source())
  for await (const _chunk of wrapped) {
    // drain
  }
}

await streamOnce('anyrouter2')
const r13in = gated.captured.at(-1)
check('s13 listed provider through llm/stream gets headers', String(r13in.headers['user-agent']).startsWith('claude-cli/2.1.220'), r13in.headers['user-agent'])
const body13 = JSON.parse(r13in.body)
check('s13 listed provider through llm/stream gets body patch', Array.isArray(body13.system) && body13.system.length >= 1, JSON.stringify(body13.system))

await streamOnce('anyrouter1')
const r13out = gated.captured.at(-1)
check('s13 unlisted provider through llm/stream untouched', !String(r13out.headers['user-agent'] ?? '').startsWith('claude-cli'), r13out.headers['user-agent'])

// Eager adapters can dispatch from next() or their iterator factory.
for (const phase of ['next', 'iterator']) {
  let pending
  const send = () => fetch(`${base}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: phase }] }),
  })
  const eagerSource = {
    [Symbol.asyncIterator]() {
      if (phase === 'iterator') pending = send()
      return (async function* () { await pending; yield { type: 'text', text: 'ok' } })()[Symbol.asyncIterator]()
    },
  }
  const wrapped = streamListener({ provider: 'anyrouter2', sessionId: `eager-${phase}` }, () => {
    if (phase === 'next') pending = send()
    return eagerSource
  })
  for await (const _chunk of wrapped) { /* drain the adapter */ }
  const captured = gated.captured.at(-1)
  check(`s13 eager ${phase} inherits provider and session scope`, String(captured.headers['user-agent']).startsWith('claude-cli') && JSON.parse(JSON.parse(captured.body).metadata.user_id).session_id === captured.headers['x-claude-code-session-id'], captured.body)
}

// Real plugin disposal must remove its stages, leaving other registrations alive.
for (const dispose of disposers.reverse()) dispose()
await streamOnce('anyrouter2')
check('s13 disposed plugin leaves no identity injection', gated.captured.at(-1).headers['originator'] === undefined, JSON.stringify(gated.captured.at(-1).headers))

// ---- scenario 14: Request headers and init override semantics ----------
configure({ profile: 'codex_tui', providers: ['anyrouter2'] })
const request14 = new Request(`${base}/v1/responses`, {
  method: 'POST',
  headers: { authorization: 'Bearer local-fixture', 'content-type': 'application/json', 'x-stainless-future-field': 'sdk' },
  body: JSON.stringify({ model: 'gpt-5', input: 'hi', stream: true }),
})
await asProvider('anyrouter2', () => fetch(request14))
const r14 = gated.captured.at(-1)
check('s14 Request authorization preserved', r14.headers.authorization === 'Bearer local-fixture', JSON.stringify(r14.headers))
check('s14 Request content type preserved', r14.headers['content-type'] === 'application/json', r14.headers['content-type'])
check('s14 Codex strips all X-Stainless names', r14.headers['x-stainless-future-field'] === undefined, JSON.stringify(r14.headers))
check('s14 Request body preserved', r14.body === JSON.stringify({ model: 'gpt-5', input: 'hi', stream: true }), r14.body)
await asProvider('anyrouter2', () => fetch(new Request(`${base}/v1/responses`, {
  method: 'POST', headers: { authorization: 'Bearer request-value', 'x-request-only': 'old' }, body: '{}',
}), { headers: { authorization: 'Bearer init-value' } }))
const r14override = gated.captured.at(-1)
check('s14 init.headers replaces Request headers', r14override.headers.authorization === 'Bearer init-value' && r14override.headers['x-request-only'] === undefined, JSON.stringify(r14override.headers))

// ---- scenario 15: opt-in Responses defaults and correlated headers -----
configure({ profile: 'codex_tui', providers: ['anyrouter2'], codexResponses: true })
const session15 = '01934821-373c-7000-8000-000000000001'
const payload15 = { model: 'gpt-5', input: [{ role: 'user', content: 'hi' }], stream: true }
const json15 = JSON.stringify(payload15)
await asProvider('anyrouter2', () => fetch(`${base}/proxy/v1/responses?fixture=true`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(json15)) }, body: json15,
}), session15)
const r15 = gated.captured.at(-1)
const body15 = JSON.parse(r15.body)
check('s15 Responses defaults match shared Codex fields', body15.store === false && body15.tool_choice === 'auto' && body15.parallel_tool_calls === true && Array.isArray(body15.tools), r15.body)
check('s15 reasoning ciphertext requested', body15.include.includes('reasoning.encrypted_content'), r15.body)
check('s15 headers and cache key share session identity', r15.headers['session-id'] === session15 && r15.headers['thread-id'] === session15 && r15.headers['x-client-request-id'] === session15 && body15.prompt_cache_key === session15, r15.body)
check('s15 SSE accept and fresh content length', r15.headers.accept === 'text/event-stream' && Number(r15.headers['content-length']) === Buffer.byteLength(r15.body), JSON.stringify(r15.headers))
check('s15 input and query retained', JSON.stringify(body15.input) === JSON.stringify(payload15.input) && r15.url === '/proxy/v1/responses?fixture=true', r15.body)

// Explicit settings survive; include adds a requested field without losing existing ones.
const explicit15 = { ...payload15, store: true, tool_choice: 'none', parallel_tool_calls: false, tools: [{ type: 'function', name: 'fixture', parameters: { type: 'object' } }], include: ['output_text'], prompt_cache_key: 'custom-cache', reasoning: { effort: 'low' }, instructions: 'Keep caller instructions.' }
await asProvider('anyrouter2', () => fetch(`${base}/v1/responses`, {
  method: 'POST', body: JSON.stringify(explicit15), headers: { 'thread-id': 'custom-thread', 'x-client-request-id': 'custom-request' },
}), session15)
const r15explicit = gated.captured.at(-1)
const body15explicit = JSON.parse(r15explicit.body)
check('s15 caller settings and tool schemas preserved', body15explicit.store === true && body15explicit.tool_choice === 'none' && body15explicit.parallel_tool_calls === false && JSON.stringify(body15explicit.tools) === JSON.stringify(explicit15.tools) && body15explicit.instructions === explicit15.instructions && body15explicit.reasoning.effort === 'low', r15explicit.body)
// Native client.rs responses_session_id is independent of Custom prompt_cache_key.
check('s15 custom cache key does not replace session identity; header overrides retained', body15explicit.prompt_cache_key === 'custom-cache' && r15explicit.headers['session-id'] === session15 && r15explicit.headers['thread-id'] === 'custom-thread' && r15explicit.headers['x-client-request-id'] === 'custom-request', JSON.stringify(r15explicit.headers))
check('s15 include retains previous fields', body15explicit.include.includes('output_text') && body15explicit.include.includes('reasoning.encrypted_content'), r15explicit.body)

// ---- scenario 16: no accidental protocol or response-parser changes ----
for (const [label, path, payload, provider] of [
  ['chat', '/v1/chat/completions', { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }], stream: true }, 'anyrouter2'],
  ['rewritten chat body', '/v1/responses', { model: 'gpt-5', messages: [], stream: true }, 'anyrouter2'],
  ['non-streaming', '/v1/responses', { model: 'gpt-5', input: 'hi', stream: false }, 'anyrouter2'],
  ['compact', '/v1/responses/compact', payload15, 'anyrouter2'],
  ['unlisted provider', '/v1/responses', payload15, 'other'],
]) {
  const body = JSON.stringify(payload)
  await asProvider(provider, () => fetch(`${base}${path}`, { method: 'POST', body }), session15)
  const captured = gated.captured.at(-1)
  check(`s16 ${label}: body and session headers untouched`, captured.body === body && captured.headers['session-id'] === undefined, captured.body)
}
await fetch(`${base}/v1/responses`, { method: 'POST', body: json15 })
check('s16 outside scope: no Responses patch', gated.captured.at(-1).body === json15 && gated.captured.at(-1).headers['session-id'] === undefined, gated.captured.at(-1).body)
configure({ profile: 'codex_tui', providers: ['anyrouter2'] })
await asProvider('anyrouter2', () => fetch(`${base}/v1/responses`, { method: 'POST', body: json15 }), session15)
check('s16 default-off: no Responses patch', gated.captured.at(-1).body === json15 && gated.captured.at(-1).headers['session-id'] === undefined, gated.captured.at(-1).body)

// ---- scenario 17: byte-view bounds, isolation, pass-through and abort ---
configure({ profile: 'codex_tui', providers: ['anyrouter2'], codexResponses: true })
const buffer17 = Buffer.from(`garbage-prefix${json15}garbage-suffix`)
const view17 = new DataView(buffer17.buffer, buffer17.byteOffset + 'garbage-prefix'.length, Buffer.byteLength(json15))
await asProvider('anyrouter2', () => fetch(`${base}/v1/responses`, { method: 'POST', body: view17 }), 'key-a')
const r17a = gated.captured.at(-1)
check('s17 byte view decodes only its own range', JSON.parse(r17a.body).store === false && !r17a.body.includes('garbage'), r17a.body)
await asProvider('anyrouter2', () => fetch(`${base}/v1/responses`, { method: 'POST', body: json15 }), 'key-b')
const id17b = gated.captured.at(-1).headers['session-id']
await asProvider('anyrouter2', () => fetch(`${base}/v1/responses`, { method: 'POST', body: json15 }), 'key-a')
check('s17 derived session ids stable and isolated', gated.captured.at(-1).headers['session-id'] === r17a.headers['session-id'] && id17b !== r17a.headers['session-id'], JSON.stringify(r17a.headers))
const results17 = await Promise.all(['concurrent-a', 'concurrent-b'].map((sessionKey) => asProvider('anyrouter2', async () => {
  const response = await fetch(`${base}/v1/responses`, { method: 'POST', body: json15 })
  await response.text()
}, sessionKey)))
const concurrent17 = gated.captured.slice(-2).map((entry) => entry.headers['session-id'])
check('s17 concurrent requests keep distinct sessions', results17.length === 2 && new Set(concurrent17).size === 2, JSON.stringify(concurrent17))
const stream17 = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(json15)); controller.close() } })
await asProvider('anyrouter2', () => fetch(`${base}/v1/responses`, { method: 'POST', body: stream17, duplex: 'half' }), session15)
check('s17 unreadable stream passes through', gated.captured.at(-1).body === json15 && gated.captured.at(-1).headers['session-id'] === undefined, gated.captured.at(-1).body)
await asProvider('anyrouter2', () => fetch(`${base}/v1/responses`, { method: 'POST', body: json15, headers: { 'content-encoding': 'zstd' } }), session15)
check('s17 compressed body passes through', gated.captured.at(-1).body === json15 && gated.captured.at(-1).headers['session-id'] === undefined, gated.captured.at(-1).body)
await asProvider('anyrouter2', () => fetch(`${base}/v1/responses`, {
  method: 'POST', body: JSON.stringify({ ...payload15, prompt_cache_key: '中文\ncache' }),
}), session15)
const invalidHeader17 = gated.captured.at(-1)
check('s17 arbitrary JSON cache key cannot invalidate session header', invalidHeader17.headers['session-id'] === session15 && JSON.parse(invalidHeader17.body).prompt_cache_key === '中文\ncache', invalidHeader17.body)
const beforeAbort17 = gated.captured.length
let aborted17 = false
try {
  await asProvider('anyrouter2', () => fetch(`${base}/v1/responses`, { method: 'POST', body: json15, signal: AbortSignal.abort() }), session15)
} catch (error) {
  aborted17 = error.name === 'AbortError'
}
check('s17 abort signal preserved without dispatch', aborted17 && gated.captured.length === beforeAbort17, String(aborted17))

gated.server.closeAllConnections?.()
gated.server.close()

// Restore pristine fetch so process teardown does not trip over the patch.
if (originalFetchDesc) {
  Object.defineProperty(globalThis, 'fetch', originalFetchDesc)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
