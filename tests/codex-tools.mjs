/** Source-level tool formatting checks; no network, credentials or real tool execution. */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/src/codex-tools.ts')) return { ...nextLoad(url, context), format: 'module-typescript' }
    return nextLoad(url, context)
  },
})
const { patchCodexToolCompatibility } = await import('../src/codex-tools.ts')

let passed = 0
function check(name, verify) {
  verify()
  passed++
  console.log(`ok ${name}`)
}
const request = (extra = {}) => ({ model: 'fixture', stream: true, input: [], ...extra })
const assistant = (content) => ({ role: 'assistant', content })
const result = (toolCallId, content, extra = {}) => ({ role: 'tool', toolCallId, content, ...extra })
const text = (value) => [{ type: 'text', text: value }]
const schema = { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false }

check('default-off remains the same export at the payload level', () => {
  const original = request({ tools: [{ name: 'forge_bash', parameters: schema }] })
  const output = patchCodexToolCompatibility(original)
  assert.deepEqual(output, request({ tools: [{ type: 'function', name: 'forge_bash', strict: false, parameters: schema }] }))
  assert.equal(original.tools[0].type, undefined)
  assert.equal(output.tools[0].parameters, schema, 'schema stays untouched by reference')
})

check('all ordinary function names and argument payloads survive', () => {
  const tools = ['forge_bash', 'forge_query', 'subagent', 'recall', 'todo_write', 'ssh_exec', 'another_plugin_tool'].map((name) => ({ name, parameters: schema }))
  const input = [{ role: 'user', content: [{ type: 'text', text: 'same request' }] },
    ...tools.map((tool, index) => assistant([{ type: 'tool-call', id: `call_${index}|fc_${index}`, name: tool.name, arguments: JSON.stringify({ command: `echo ${index}`, timeoutMs: 1000 }) }])),
    ...tools.map((tool, index) => result(`call_${index}|fc_${index}`, text(`stdout for ${tool.name}`)))]
  const originalInput = structuredClone(input)
  const output = patchCodexToolCompatibility(request({ tools, input }))
  assert.deepEqual(output.tools.map((tool) => tool.name), tools.map((tool) => tool.name))
  assert.deepEqual(output.tools.map((tool) => tool.type), tools.map(() => 'function'))
  assert.equal(output.tools[0].strict, false)
  assert.equal(output.input[0], input[0])
  assert.deepEqual(output.input[0], originalInput[0])
  for (let index = 0; index < tools.length; index++) {
    const call = output.input[1 + index]
    assert.deepEqual(call, { type: 'function_call', call_id: `call_${index}`, id: `fc_${index}`, name: tools[index].name, arguments: originalInput[1 + index].content[0].arguments })
    const toolResult = output.input[1 + tools.length + index]
    assert.deepEqual(toolResult, { type: 'function_call_output', call_id: `call_${index}`, output: `stdout for ${tools[index].name}` })
  }
  assert.equal(input[1].content[0].type, 'tool-call')
})

check('parallel calls and reversed results keep the original correlation', () => {
  const first = { id: 'call_a|fc_a', name: 'first', arguments: '{"command":"a"}' }
  const second = { id: 'call_b|fc_b', name: 'second', arguments: '{"command":"b"}' }
  const output = patchCodexToolCompatibility(request({
    input: [assistant([{ type: 'tool-call', ...first }, { type: 'tool-call', ...second }]), result(second.id, text('B')), result(first.id, text('A'))],
  }))
  assert.deepEqual(output.input.map((item) => [item.type, item.call_id, item.name, item.output]), [
    ['function_call', 'call_a', 'first', undefined], ['function_call', 'call_b', 'second', undefined],
    ['function_call_output', 'call_b', undefined, 'B'], ['function_call_output', 'call_a', undefined, 'A'],
  ])
})

check('different content blocks, encodings and caller errors remain precise', () => {
  const call = { type: 'tool-call', id: 'call_special|provider_suffix', name: 'alias', arguments: '{"value":"中文 \\u4e2d","raw":"line1\\nline2"}' }
  const plainId = { ...call, id: 'call_special|provider_suffix2' }
  const output = patchCodexToolCompatibility(request({
    input: [
      { role: 'user', content: [{ type: 'text', text: 'unchanged' }] },
      assistant([{ type: 'text', text: 'before\n' }, { type: 'reasoning', text: 'internal only' }, { type: 'tool-call', ...call }, { type: 'text', text: 'between' }, { type: 'tool-call', ...plainId },
        { type: 'text', text: '{not replaced' }]),
      result(call.id, [{ type: 'text', text: 'line1\nline2' }, { type: 'text', text: '中文' }], { isError: false }),
      result(plainId.id, [], { isError: true }),
    ],
  }))
  assert.equal(output.input[0].content[0].text, 'unchanged')
  assert.deepEqual(output.input[1].content, [{ type: 'output_text', text: 'before\n' }])
  assert.deepEqual(output.input[2], { type: 'function_call', call_id: 'call_special', name: 'alias', arguments: call.arguments })
  assert.equal(output.input[3].content[0].text, 'between')
  assert.deepEqual(output.input[4], { type: 'function_call', call_id: 'call_special', name: 'alias', arguments: call.arguments })
  assert.equal(output.input[5].content[0].text, '{not replaced')
  assert.deepEqual(output.input[6], { type: 'function_call_output', call_id: 'call_special', output: 'line1\nline2\n中文' })
  assert.deepEqual(output.input[7], { type: 'function_call_output', call_id: 'call_special', output: '' })
})

check('existing Responses and non-function tools pass through, including nested schema objects', () => {
  const nativeTool = { type: 'function', name: 'recall', strict: false, parameters: schema }
  const custom = { type: 'custom', name: 'apply_patch', description: 'freeform', format: { type: 'grammar', syntax: 'lark', definition: '...' } }
  const namespace = { type: 'namespace', name: 'message_user', tools: [nativeTool] }
  const nativeCall = { type: 'function_call', call_id: 'call_old', id: 'fc_old', name: 'recall', arguments: '{"unchanged":true}' }
  const nativeOutput = { type: 'function_call_output', call_id: 'call_old', output: 'not modified' }
  const nativeReasoning = { type: 'reasoning', summary: [{ type: 'summary_text', text: 'signed reasoning' }], encrypted_content: 'ciphertext' }
  const original = request({ tools: [nativeTool, custom, namespace], input: [nativeCall, nativeReasoning, nativeOutput] })
  const output = patchCodexToolCompatibility(original)
  assert.equal(output, original)
  assert.equal(output.tools[0], nativeTool)
  assert.equal(output.input[0], nativeCall)
  assert.equal(output.input[1], nativeReasoning)
  assert.equal(output.tools[2], namespace)
})

check('nested function wrappers normalize without mutating declaration schema', () => {
  const wrapped = { type: 'function', function: { name: 'plugin_style', description: 'nested', parameters: schema, strict: true } }
  const output = patchCodexToolCompatibility(request({ tools: [wrapped] }))
  assert.deepEqual(output.tools, [{ type: 'function', name: 'plugin_style', parameters: schema, strict: true, description: 'nested' }])
  assert.equal(output.tools[0].parameters, schema)
  assert.equal(wrapped.function.parameters, schema)
})

check('non-function and unsupported message blocks are preserved rather than silently dropped', () => {
  const unknownBlock = { type: 'image', text: 'unsupported block on assistant message' }
  const extendedAssistant = assistant([{ type: 'tool-call', id: 'call_x', name: 'one', arguments: '{}' }, unknownBlock])
  const malformedAssistant = assistant([{ type: 'tool-call', id: 'call_y', name: 'two', arguments: undefined }])
  const toolWithStructuredContent = result('call_y', [{ type: 'image', attachment: 'opaque' }])
  const original = request({ tools: [{ type: 'function', name: 'one', parameters: schema, strict: false }, { type: 'web_search_preview' }], input: [extendedAssistant, malformedAssistant, toolWithStructuredContent, { role: 'user', content: [unknownBlock] }] })
  const output = patchCodexToolCompatibility(original)
  assert.equal(output, original)
})

check('only streaming Responses bodies are handled and no-op payloads retain identity', () => {
  const tool = { name: 'custom_tool', parameters: schema }
  for (const body of [{ model: 'fixture', stream: false, tools: [tool], input: [] }, { model: 'fixture', stream: true, messages: [], tools: [tool] }, { stream: true, input: 'plain', tools: [tool] }, null, { model: 'fixture', stream: true, input: 'hello' }]) {
    assert.equal(patchCodexToolCompatibility(body), body)
  }
  const noChange = request({ tools: [{ type: 'function', name: 'native', parameters: schema, strict: false }], input: 'same' })
  assert.equal(patchCodexToolCompatibility(noChange), noChange)
})

check('non-replay DSH fields survive and id-less call ids stay call ids', () => {
  const output = patchCodexToolCompatibility(request({
    tools: [], parallel_tool_calls: true, metadata: { keep: true },
    input: [assistant([{ type: 'tool-call', id: 'local_call', name: 'local', arguments: '{"command":"pwd"}' }]), result('local_call', text('/workspace'), { isError: true })],
  }))
  assert.equal(output.metadata.keep, true)
  assert.equal(output.parallel_tool_calls, true)
  assert.deepEqual(output.input, [
    { type: 'function_call', call_id: 'local_call', name: 'local', arguments: '{"command":"pwd"}' },
    { type: 'function_call_output', call_id: 'local_call', output: '/workspace' },
  ])
})

console.log(`\n${passed} Codex tool formatting checks passed`)
