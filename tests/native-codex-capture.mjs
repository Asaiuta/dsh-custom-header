/**
 * Optional, offline native Codex Responses capture. No plugin bundle is imported.
 * Run: node tests/native-codex-capture.mjs --run [--wire-baseline]
 * Windows 0.180.0 requires explicitly accepting the limited wire baseline;
 * it may discover host skills, so this does not prove filesystem isolation.
 * Requires an already installed Codex CLI and Node with zstd support if Codex compresses.
 * CODEX_BIN may name an existing native Codex executable. Nothing is installed.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as zlib from 'node:zlib'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const outputDir = path.resolve(scriptDir, '../../artifacts/dsh-custom-header-codex-parity')
const marker = 'DSH_NATIVE_CODEX_ECHO_OK'
const finalText = 'Offline native Codex capture complete.'
const fakeKey = 'offline-capture-fake-key-not-a-credential'
const limit = 16 * 1024 * 1024
const runTimeoutMs = 60000
const windows = process.platform === 'win32'

async function exists(filename) {
  try { await access(filename); return true } catch { return false }
}

async function findCodex() {
  if (process.env.CODEX_BIN) {
    const binary = path.resolve(process.env.CODEX_BIN)
    assert(await exists(binary), 'CODEX_BIN must name an installed native executable')
    return binary
  }
  const target = {
    'win32-x64': 'x86_64-pc-windows-msvc',
    'win32-arm64': 'aarch64-pc-windows-msvc',
    'linux-x64': 'x86_64-unknown-linux-musl',
    'linux-arm64': 'aarch64-unknown-linux-musl',
    'darwin-x64': 'x86_64-apple-darwin',
    'darwin-arm64': 'aarch64-apple-darwin',
  }[`${process.platform}-${process.arch}`]
  const packageName = `codex-${process.platform === 'win32' ? 'win32' : process.platform}-${process.arch}`
  const executable = windows ? 'codex.exe' : 'codex'
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const direct = path.join(dir, executable)
    if (await exists(direct)) {
      const resolved = await realpath(direct)
      const handle = await open(resolved, 'r')
      const prefix = Buffer.alloc(2)
      try { await handle.read(prefix, 0, 2, 0) } finally { await handle.close() }
      if (prefix.toString() !== '#!') return resolved
    }
    for (const root of [path.join(dir, 'node_modules/@openai/codex'), path.join(dir, '../lib/node_modules/@openai/codex')]) {
      for (const vendor of [path.join(root, `node_modules/@openai/${packageName}/vendor`), path.join(root, 'vendor')]) {
        const binary = path.join(vendor, target || 'unsupported', 'bin', executable)
        if (await exists(binary)) return await realpath(binary)
      }
    }
  }
  throw new Error('No installed native Codex executable found; set CODEX_BIN. Installation is intentionally disabled.')
}

export async function captureNativeCodex({ allowLimitedWireBaseline = false } = {}) {
  const outputPrefix = allowLimitedWireBaseline ? 'native-codex.wire-baseline' : 'native-codex'
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-native-codex-'))
  const isolatedHome = path.join(temporaryRoot, 'home')
  const isolatedCwd = path.join(temporaryRoot, 'workspace')
  await mkdir(isolatedHome)
  await mkdir(isolatedCwd)
  const replacements = [
    [temporaryRoot, '<ISOLATED_ROOT>'],
    [temporaryRoot.replaceAll('\\', '/'), '<ISOLATED_ROOT>'],
    ...['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA'].map((key) => [process.env[key], `<HOST_${key}>`]),
  ].filter(([value]) => value && value.length > 3).sort((a, b) => b[0].length - a[0].length)

  function sanitize(value) {
    if (typeof value === 'string') {
      let clean = value.replaceAll(fakeKey, '<FAKE_CREDENTIAL_REDACTED>')
      for (const [from, to] of replacements) {
        for (const form of [from.replaceAll('\\', '\\\\'), from.replaceAll('\\', '/'), from]) clean = clean.split(form).join(to)
      }
      return clean
    }
    if (Array.isArray(value)) return value.map(sanitize)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item)]))
    return value
  }

  function sanitizeRawHeaders(rawHeaders) {
    const sanitized = [...rawHeaders]
    for (let i = 0; i < sanitized.length; i += 2) {
      if (/authorization|api[-_]?key|cookie|token/i.test(sanitized[i])) sanitized[i + 1] = '<REDACTED>'
      else sanitized[i + 1] = sanitize(sanitized[i + 1])
    }
    return sanitized
  }

  const environment = {}
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'ComSpec', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL']) {
    if (process.env[key]) environment[key] = process.env[key]
  }
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const shellBinary = windows ? path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe') : '/bin/sh'
  environment.PATH = windows ? [path.join(systemRoot, 'System32'), systemRoot, path.dirname(shellBinary)].join(path.delimiter) : '/usr/bin:/bin'
  Object.assign(environment, {
    CODEX_HOME: isolatedHome, HOME: isolatedHome, USERPROFILE: isolatedHome,
    APPDATA: isolatedHome, LOCALAPPDATA: isolatedHome, XDG_CONFIG_HOME: isolatedHome,
    XDG_DATA_HOME: isolatedHome, XDG_CACHE_HOME: isolatedHome,
    TEMP: temporaryRoot, TMP: temporaryRoot, TMPDIR: temporaryRoot,
    USER: 'offline-capture', USERNAME: 'offline-capture', LOGNAME: 'offline-capture',
    DSH_CAPTURE_FAKE_API_KEY: fakeKey,
    NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1',
    DO_NOT_TRACK: '1', CI: '1', TERM: 'dumb',
  })

  async function runChild(binary, args, timeoutMs) {
    const child = spawn(binary, args, { cwd: isolatedCwd, env: environment, shell: false, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', timedOut = false, overflow = false
    let stopping
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    async function stop() {
      if (stopping) return stopping
      stopping = (async () => {
        if (child.exitCode !== null || child.signalCode !== null) return
        if (windows) {
          const killer = spawn(path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32/taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
          await new Promise((resolve) => {
            const timer = setTimeout(() => { killer.kill(); resolve() }, 5000)
            killer.once('error', () => { clearTimeout(timer); resolve() })
            killer.once('close', () => { clearTimeout(timer); resolve() })
          })
        }
        if (child.exitCode === null && child.signalCode === null) {
          if (!windows) { try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') } }
          else child.kill('SIGKILL')
        }
      })()
      return stopping
    }
    for (const [stream, key] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
      stream.setEncoding('utf8')
      stream.on('data', (text) => {
        if (key === 'stdout') stdout += text
        else stderr += text
        if (stdout.length + stderr.length > limit) { overflow = true; void stop() }
      })
    }
    const timer = setTimeout(() => { timedOut = true; void stop() }, timeoutMs)
    try {
      const status = await closed
      if (stopping) await stopping
      return { ...status, timedOut, overflow, stdout: stdout.slice(0, limit), stderr: stderr.slice(0, limit) }
    } finally { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) { await stop(); await closed.catch(() => {}) } }
  }

  function toolsFromRequest(body) {
    const result = []
    for (const tool of body.tools || []) {
      if (tool.type === 'namespace') {
        for (const nested of tool.tools || tool.functions || []) result.push({ ...nested, namespace: tool.name })
      } else result.push(tool)
    }
    return result
  }

  function selectEchoTool(body) {
    const tools = toolsFromRequest(body)
    const tool = ['exec_command', 'shell_command', 'shell'].map((name) => tools.find((candidate) => candidate.name === name)).find(Boolean)
    assert(tool, `No supported shell tool in actual request: ${tools.map((item) => item.name || item.type).join(', ')}`)
    assert.equal(tool.type, 'function', 'Echo replay requires an actual function tool schema')
    const properties = tool.parameters?.properties || {}
    const args = {}
    if (properties.cmd?.type === 'string') args.cmd = `echo ${marker}`
    else if (properties.command?.type === 'string') args.command = `echo ${marker}`
    else if (properties.command?.type === 'array') args.command = windows ? ['cmd.exe', '/d', '/c', `echo ${marker}`] : ['sh', '-c', `echo ${marker}`]
    else throw new Error(`Unknown command shape for observed tool ${tool.name}`)
    if (properties.workdir) args.workdir = isolatedCwd
    if (properties.login) args.login = false
    if (properties.shell?.type === 'string' && !allowLimitedWireBaseline) args.shell = shellBinary
    if (properties.max_output_tokens) args.max_output_tokens = 1000
    if (properties.yield_time_ms) args.yield_time_ms = 10000
    if (properties.timeout_ms) args.timeout_ms = 10000
    for (const key of tool.parameters?.required || []) assert(key in args, `Unsupported required argument ${key} in actual tool schema`)
    return { tool, args }
  }

  let server, mock, binary, version, featureList, invocation, result, selected, error
  const requests = []
  const sseReplies = []
  try {
    binary = await findCodex()
    replacements.push([binary, '<INSTALLED_CODEX_BINARY>'])
    const versionResult = await runChild(binary, ['--version'], 10000)
    assert.equal(versionResult.code, 0, `Installed Codex version failed: ${versionResult.stderr}`)
    version = versionResult.stdout.trim()
    const helpResult = await runChild(binary, ['exec', '--help'], 10000)
    assert.equal(helpResult.code, 0, `Installed Codex exec help failed: ${helpResult.stderr}`)
    assert(helpResult.stdout.includes('--ephemeral') && helpResult.stdout.includes('--web-search'), 'Installed Codex lacks required isolation flags')
    featureList = await runChild(binary, ['features', 'list'], 10000)
    assert.equal(featureList.code, 0, `Feature discovery failed: ${featureList.stderr}`)
    const knownFeatures = featureList.stdout.split('\n').map((line) => line.trim().split(/\s+/)[0])
    assert(knownFeatures.includes('skip_host_skill_discovery'), 'Installed Codex cannot disable host skill discovery; isolated capture is unavailable')
    if (windows && !allowLimitedWireBaseline) {
      throw new Error('Windows Codex 0.180.0 was observed reading host skills via Windows known folders despite an isolated CODEX_HOME/HOME/USERPROFILE and skip_host_skill_discovery=true. No validated global read-disable option exists in its official schema. Refusing another exec attempt; no model request or user-context capture is persisted.')
    }
    const disableFeatures = knownFeatures.filter((name) => /websocket|remote_models|shell_snapshot|multi_agent|apps|plugin|memor|hook|telemetry|feedback|analytics|remote_control|host_skills_read|skill_mcp_dependency|statsig|api_key_model_discovery|browser|computer_use|daemon|in_app|system_proxy_fallback/.test(name))
    mock = await createResponsesCaptureMock({
      requests, sseReplies, sanitizeHeaders: sanitizeRawHeaders, sanitizeReply: sanitize,
      sanitizeJson(json) {
        const sanitizedJson = sanitize(json)
        const serialized = JSON.stringify(sanitizedJson)
        assert(!serialized.includes('<HOST_'), 'Codex included ambient host-directory context; refusing to persist that payload')
        assert(!/skills_instructions|Skill roots/.test(serialized), 'Codex included a skills catalog; refusing to persist that payload')
        return sanitizedJson
      },
      replyForRequest(json, round) {
        if (round === 1) {
          selected = selectEchoTool(json)
          const item = { id: 'fc_offline_echo', type: 'function_call', status: 'completed', call_id: 'call_offline_echo', name: selected.tool.name, arguments: JSON.stringify(selected.args) }
          if (selected.tool.namespace) item.namespace = selected.tool.namespace
          return item
        }
        const output = (json.input || []).find((entry) => entry.type === 'function_call_output' && entry.call_id === 'call_offline_echo')
        assert(output, 'Second request did not contain matching function_call_output')
        assert(JSON.stringify(output.output).includes(marker), 'Native shell output did not contain the harmless echo marker')
        assert(/Process exited with code 0/.test(String(output.output)), 'Native echo did not report exit code 0')
        return { id: 'msg_offline_final', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: finalText, annotations: [] }] }
      },
    })
    server = mock.server
    const { baseUrl } = mock
    Object.assign(environment, { HTTP_PROXY: baseUrl, HTTPS_PROXY: baseUrl, ALL_PROXY: baseUrl, http_proxy: baseUrl, https_proxy: baseUrl, all_proxy: baseUrl })
    const config = [
      'model = "gpt-5.1-codex"', 'model_provider = "offline_capture"',
      'model_reasoning_effort = "low"', 'web_search = "disabled"',
      'approval_policy = "never"', 'sandbox_mode = "danger-full-access"',
      '[model_providers.offline_capture]', 'name = "Isolated localhost capture"',
      `base_url = "${baseUrl}"`, 'wire_api = "responses"',
      'env_key = "DSH_CAPTURE_FAKE_API_KEY"', 'requires_openai_auth = false',
      'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0', 'stream_idle_timeout_ms = 15000',
      '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
      '[otel]', 'exporter = "none"', 'log_user_prompt = false',
      '[features]', 'skip_host_skill_discovery = true', ...disableFeatures.map((name) => `${name} = false`),
      '[agents]', 'enabled = false',
      ...(allowLimitedWireBaseline ? ['[skills]', 'include_instructions = false', '[skills.bundled]', 'enabled = false'] : []),
      '[shell_environment_policy]', 'inherit = "none"',
      'set = { PATH = "' + (environment.PATH || '').replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '", USERPROFILE = "' + isolatedHome.replaceAll('\\', '\\\\') + '", HOME = "' + isolatedHome.replaceAll('\\', '\\\\') + '" }',
    ].join('\n') + '\n'
    await writeFile(path.join(isolatedHome, 'config.toml'), config)
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '--ignore-rules', '--no-read-memories', '--no-subagents', '--web-search', 'disabled', '--color', 'never', '--json', '--dangerously-bypass-approvals-and-sandbox', '-C', isolatedCwd, `This is an isolated offline transport test. Execute only the harmless echo command that prints ${marker}. Do not inspect any files, contact any network service, or execute other commands. Then return the short final answer supplied by the mock.`]
    invocation = { executable: '<INSTALLED_CODEX_BINARY>', arguments: sanitize(args), baseUrl, isolatedCodexHomeAndCwd: true, fullFilesystemIsolation: false, enabledFeatures: ['skip_host_skill_discovery'], disabledFeatures: disableFeatures, timeoutMs: runTimeoutMs, config: sanitize(config) }
    console.log(`Installed ${version}; starting ${allowLimitedWireBaseline ? 'limited wire baseline' : 'isolated'} HTTP two-round capture.`)
    result = await runChild(binary, args, runTimeoutMs)
    if (mock.error) throw mock.error
    if (error) throw error
    assert(!result.timedOut, 'Codex exceeded the strict 60-second timeout')
    assert(!result.overflow, 'Codex output exceeded capture limit')
    assert.equal(result.code, 0, `Codex exited ${result.code}; raw diagnostics are intentionally omitted`)
    if (!allowLimitedWireBaseline) assert(!sanitize(result.stderr).includes('<HOST_'), 'Native diagnostics referenced host skill discovery')
    assert.equal(requests.length, 2, 'Expected exactly two POST /responses requests')
    assert(result.stdout.includes(finalText), 'Final mocked answer was not observed in Codex output')
  } catch (failure) { error ||= failure }
  finally {
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) }
    await rm(temporaryRoot, { recursive: true, force: true })
  }

  await mkdir(outputDir, { recursive: true })
  const toolOutput = requests[1]?.json?.input?.find((entry) => entry.type === 'function_call_output' && entry.call_id === 'call_offline_echo')
  const report = sanitize({
    status: error ? 'failed' : 'passed', scope: allowLimitedWireBaseline ? 'limited-wire-baseline' : 'filesystem-isolated-attempt', fullFilesystemIsolation: false, hostSkillDiscoveryMayReadUserDirectories: windows, skillsInjectionDisabled: allowLimitedWireBaseline,
    installedVersion: version || null, expectedVersion: 'codex-cli 0.180.0', versionMatches: version === 'codex-cli 0.180.0',
    nodeVersion: process.version, platform: process.platform, architecture: process.arch,
    isolation: { independentCodexHome: true, independentCwd: true, fakeCredentialOnly: true, userAuthReadByHarness: false, externalFeaturesConfiguredOff: Boolean(invocation), hostSkillDiscoveryRequestedOff: Boolean(invocation), hostContextAbsentInCapturedRequests: requests.length === 2 && !JSON.stringify(requests).includes('<HOST_'), listener: server ? '127.0.0.1' : null, temporaryFilesRemoved: true },
    verifiedEnvironmentBlocker: windows ? { version: 'codex-cli 0.180.0', isolatedHomeInsufficient: true, skipHostSkillDiscoveryFlagInsufficient: true, contaminatedCapturesDiscarded: true, furtherUnrestrictedExecAttemptsRefused: true, explicitlyAuthorizedLimitedAttempt: allowLimitedWireBaseline, officialSchema: 'https://cdn.jsdelivr.net/gh/openai/codex@rust-v0.180.0/codex-rs/core/config.schema.json', priorRejectedAttempt: { exitCode: 1, persistedPostCount: 0, reason: 'ambient host context detected before persistence' } } : null,
    invocation, requestCount: requests.length, actualTool: selected ? { name: selected.tool.name, namespace: selected.tool.namespace, schema: selected.tool.parameters, arguments: selected.args } : null,
    toolOutput: toolOutput || null, process: result ? { code: result.code, signal: result.signal, timedOut: result.timedOut, overflow: result.overflow } : null,
    error: error ? { name: error.name, message: error.message } : null,
  })
  await writeFile(path.join(outputDir, `${outputPrefix}.requests.json`), JSON.stringify(requests, null, 2) + '\n')
  await writeFile(path.join(outputDir, `${outputPrefix}.sse-replies.json`), JSON.stringify(sseReplies, null, 2) + '\n')
  await writeFile(path.join(outputDir, `${outputPrefix}.report.json`), JSON.stringify(report, null, 2) + '\n')
  const cleanDiagnostic = (text) => sanitize(text).includes('<HOST_') ? '<OMITTED: diagnostic contained ambient host context>\n' : sanitize(text)
  await writeFile(path.join(outputDir, `${outputPrefix}.stdout.jsonl`), allowLimitedWireBaseline ? '<OMITTED: limited wire baseline does not persist native stdout>\n' : cleanDiagnostic(result?.stdout || ''))
  await writeFile(path.join(outputDir, `${outputPrefix}.stderr.txt`), allowLimitedWireBaseline ? '<OMITTED: native host discovery diagnostics are not persisted>\n' : cleanDiagnostic(result?.stderr || featureList?.stderr || ''))
  console.log(JSON.stringify(report, null, 2))
  console.log(`Capture artifacts: ${outputDir}`)
  return report
}

/** Write the same standard Responses SSE used by the measured native session. */
export function writeResponsesSse(res, round, item, model = 'gpt-5.1-codex', { reasoningFixture = false, excludeStreamFields = [] } = {}) {
  let sequence = 0
  const events = []
  const responseId = `resp_offline_capture_${round}`
  const response = (output, status) => ({ id: responseId, object: 'response', created_at: 1700000000, status, model, output, usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } })
  function send(type, data) {
    const event = { type, sequence_number: sequence++, ...data }
    if (type.endsWith('.delta') && excludeStreamFields.includes('delta.sequence_number')) delete event.sequence_number
    if (type === 'response.output_item.added' && event.item.type === 'reasoning' && excludeStreamFields.includes('reasoning.added.encrypted_content')) {
      event.item = { ...event.item }
      delete event.item.encrypted_content
    }
    events.push(event)
    res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`)
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-request-id': `offline-request-${round}` })
  send('response.created', { response: response([], 'in_progress') })
  send('response.in_progress', { response: response([], 'in_progress') })
  send('response.output_item.added', { output_index: 0, item: item.type === 'function_call' ? { ...item, arguments: '' } : { ...item, content: [] } })
  if (item.type === 'function_call') {
    send('response.function_call_arguments.delta', { output_index: 0, item_id: item.id, delta: item.arguments })
    send('response.function_call_arguments.done', { output_index: 0, item_id: item.id, arguments: item.arguments })
  } else {
    const text = item.content[0].text
    send('response.content_part.added', { output_index: 0, item_id: item.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
    send('response.output_text.delta', { output_index: 0, item_id: item.id, content_index: 0, delta: text })
    send('response.output_text.done', { output_index: 0, item_id: item.id, content_index: 0, text })
    send('response.content_part.done', { output_index: 0, item_id: item.id, content_index: 0, part: item.content[0] })
  }
  send('response.output_item.done', { output_index: 0, item })
  const output = [item]
  if (reasoningFixture) {
    const reasoning = { id: `rs_offline_${round}`, type: 'reasoning', summary: [{ type: 'summary_text', text: 'Offline fixture reasoning.' }], encrypted_content: 'offline-encrypted-reasoning-fixture' }
    send('response.output_item.added', { output_index: 1, item: { ...reasoning, summary: [] } })
    send('response.reasoning_summary_text.delta', { output_index: 1, item_id: reasoning.id, summary_index: 0, delta: reasoning.summary[0].text })
    send('response.output_item.done', { output_index: 1, item: reasoning })
    output.push(reasoning)
  }
  send('response.completed', { response: response(output, 'completed') })
  res.end()
  return { round, item, events }
}

/** Local HTTP mock shared by native Codex and the real DSH Responses adapter. */
export async function createResponsesCaptureMock({ replyForRequest, requests = [], sseReplies = [], sanitizeJson = (value) => value, sanitizeReply = (value) => value, sanitizeHeaders = redactRawHeaders, model, reasoningFixture = false } = {}) {
  assert.equal(typeof replyForRequest, 'function', 'replyForRequest must derive replies from the observed request')
  let error
  const server = http.createServer(async (req, res) => {
    try {
      assert(['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress), 'Only loopback clients are allowed')
      assert.equal(req.headers.host, `127.0.0.1:${server.address().port}`, 'Only this local mock Host is allowed')
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/responses')
      assert(requests.length < 2, 'Unexpected extra model request')
      const chunks = []
      let bytes = 0
      for await (const chunk of req) { bytes += chunk.length; assert(bytes <= limit, 'HTTP request exceeds capture limit'); chunks.push(chunk) }
      const compressed = Buffer.concat(chunks)
      const encoding = req.headers['content-encoding'] || 'identity'
      const decoded = encoding === 'zstd' ? zlib.zstdDecompressSync(compressed, { maxOutputLength: limit })
        : encoding === 'gzip' ? zlib.gunzipSync(compressed, { maxOutputLength: limit })
        : encoding === 'identity' ? compressed : (() => { throw new Error(`Unsupported encoding: ${encoding}`) })()
      assert(decoded.length <= limit, 'Decoded request exceeds capture limit')
      const json = JSON.parse(decoded.toString('utf8'))
      requests.push({ index: requests.length + 1, method: req.method, url: req.url, rawHeaders: sanitizeHeaders(req.rawHeaders), contentEncoding: encoding, wireBytes: compressed.length, decodedBytes: decoded.length, json: sanitizeJson(json) })
      const item = await replyForRequest(json, requests.length)
      sseReplies.push(sanitizeReply(writeResponsesSse(res, requests.length, item, model || json.model, { reasoningFixture, excludeStreamFields: String(req.headers['x-codex-exclude-stream-fields'] || '').split(',') })))
    } catch (failure) {
      error ||= failure
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: failure.message, type: 'offline_capture_error' } }))
    }
  })
  server.requestTimeout = 10000
  server.headersTimeout = 10000
  server.on('connect', (_req, socket) => { error ||= new Error('Unexpected proxy CONNECT: external network is disabled'); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n') })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return {
    server, baseUrl: `http://127.0.0.1:${server.address().port}`, requests, sseReplies,
    get error() { return error },
    async close() { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) },
  }
}

export function redactRawHeaders(rawHeaders) {
  const result = [...rawHeaders]
  for (let i = 0; i < result.length; i += 2) if (/authorization|api[-_]?key|cookie|token/i.test(result[i])) result[i + 1] = '<REDACTED>'
  return result
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.includes('--run') && args.every((arg) => ['--run', '--wire-baseline'].includes(arg)) && new Set(args).size === args.length) {
    const report = await captureNativeCodex({ allowLimitedWireBaseline: args.includes('--wire-baseline') })
    if (report.status !== 'passed') process.exitCode = 1
  } else {
    console.log('Optional offline test: node tests/native-codex-capture.mjs --run [--wire-baseline]')
    console.log('--wire-baseline permits known Windows host discovery but rejects all host paths/skills in captured JSON.')
    console.log('Import createResponsesCaptureMock / writeResponsesSse to reuse the local mock without starting Codex.')
    if (process.argv.length > 2 && process.argv[2] !== '--help') process.exitCode = 1
  }
}
