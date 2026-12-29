/** Production-bundle tests with stub transport; no network or model credentials. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const libUrl = process.env.SMOKE_LIB
  ? pathToFileURL(process.env.SMOKE_LIB).href
  : new URL('../lib/index.js', import.meta.url).href
const { ensureFetchPipeline, registerFetchMiddleware } = await import(libUrl)
const pipelineKey = Symbol.for('dsh-custom-header.fetch.pipeline.v1')
const pristineDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch')

async function fixture(run, options = {}) {
  const events = []
  const disposers = []
  const base = async (input, init) => {
    events.push(`base:${input}`)
    if (input === 'reject') throw new Error('fixture failure')
    return new Response(String(input), { headers: { 'x-fixture': 'base' } })
  }
  delete globalThis[pipelineKey]
  Object.defineProperty(globalThis, 'fetch', {
    value: base, configurable: true, writable: true, enumerable: options.enumerable ?? false,
  })
  const original = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  const register = (name = 'middleware', priority = 1, action) => {
    const dispose = registerFetchMiddleware({
      name, priority,
      middleware: async (args) => {
        events.push(`${name}:${args.input}`)
        return action ? action(args) : args.next(args.input, args.init)
      },
    })
    disposers.push(dispose)
    return dispose
  }
  const wrap = (name, { asynchronous = false, action } = {}) => {
    const previous = globalThis.fetch
    let calls = 0
    const wrapper = async (input, init) => {
      if (++calls > 30) throw new Error(`bounded recursion: ${name}`)
      events.push(`${name}:${input}`)
      if (asynchronous) await Promise.resolve()
      if (action) await action(input, init)
      return previous(input, init)
    }
    globalThis.fetch = wrapper
    return wrapper
  }
  try {
    await run({ events, base, original, register, wrap })
  } finally {
    for (const dispose of disposers.reverse()) dispose()
    Object.defineProperty(globalThis, 'fetch', pristineDescriptor)
    delete globalThis[pipelineKey]
  }
}

await test('middleware order, stable facade and exact descriptor restoration', { timeout: 3000 }, () => fixture(async ({ events, original, register }) => {
  const disposeB = register('B', 2)
  const captured = globalThis.fetch
  const disposeA = register('A', 1)
  register('C', 2)
  assert.equal(globalThis.fetch, captured)
  assert.equal(await (await captured('root')).text(), 'root')
  assert.deepEqual(events, ['A:root', 'B:root', 'C:root', 'base:root'])
  disposeA()
  disposeB()
  const entries = ensureFetchPipeline().middlewares
  assert.deepEqual(entries.map((entry) => entry.name), ['C'])
  // The fixture owns C's disposer and restores the original descriptor below.
  assert.equal(original.enumerable, false)
}))

await test('last disposal restores descriptor and disables captured facades', { timeout: 3000 }, () => fixture(async ({ events, original, register }) => {
  const dispose = register()
  const captured = globalThis.fetch
  dispose()
  dispose()
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'fetch'), original)
  assert.equal(ensureFetchPipeline().installed, false)
  await captured('old')
  await globalThis.fetch('new')
  assert.deepEqual(events, ['base:old', 'base:new'])
}))

await test('ensure before a preinstalled wrapper does not lose the wrapper', { timeout: 3000 }, () => fixture(async ({ events, register, wrap }) => {
  ensureFetchPipeline()
  wrap('before-1')
  wrap('before-2')
  register()
  await fetch('root')
  assert.deepEqual(events, ['middleware:root', 'before-2:root', 'before-1:root', 'base:root'])
}))

await test('multiple pre/post-install wrappers execute once and survive disposal', { timeout: 3000 }, () => fixture(async ({ events, original, register, wrap }) => {
  wrap('before-1')
  wrap('before-2')
  const dispose = register()
  wrap('after-1', { asynchronous: true })
  const lastWrapper = wrap('after-2', { asynchronous: true })
  const captured = fetch
  await fetch('root')
  assert.deepEqual(events, ['middleware:root', 'after-2:root', 'after-1:root', 'before-2:root', 'before-1:root', 'base:root'])
  dispose()
  const restored = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  assert.equal(restored.value, lastWrapper)
  assert.equal(restored.enumerable, original.enumerable)
  assert.equal(restored.writable, original.writable)
  events.length = 0
  await fetch('restored')
  await captured('captured')
  for (const input of ['restored', 'captured']) {
    assert.deepEqual(events.filter((event) => event.endsWith(`:${input}`)), [
      `after-2:${input}`, `after-1:${input}`, `before-2:${input}`, `before-1:${input}`, `base:${input}`,
    ])
  }
}))

await test('async wrapper contexts isolate concurrent success and rejection', { timeout: 3000 }, () => fixture(async ({ events, register, wrap }) => {
  register()
  wrap('W1', { asynchronous: true })
  wrap('W2', { asynchronous: true })
  const result = await Promise.allSettled([fetch('A'), fetch('B'), fetch('reject')])
  assert.deepEqual(result.map((entry) => entry.status), ['fulfilled', 'fulfilled', 'rejected'])
  for (const input of ['A', 'B', 'reject']) {
    assert.deepEqual(events.filter((event) => event.endsWith(`:${input}`)), [
      `middleware:${input}`, `W2:${input}`, `W1:${input}`, `base:${input}`,
    ])
  }
}))

await test('middleware child fetch is a fresh request', { timeout: 3000 }, () => fixture(async ({ events, register, wrap }) => {
  register('middleware', 1, async ({ input, init, next }) => {
    if (input === 'parent') await fetch('child')
    return next(input, init)
  })
  wrap('W', { asynchronous: true })
  await fetch('parent')
  assert.deepEqual(events, ['middleware:parent', 'middleware:child', 'W:child', 'base:child', 'W:parent', 'base:parent'])
}))

await test('fresh wrapper child clears inherited transport scope before middleware', { timeout: 3000 }, () => fixture(async ({ events, register, wrap }) => {
  let beforeWrapper
  register('middleware', 1, async ({ input, init, next }) => {
    if (input === 'child') await beforeWrapper('grandchild')
    return next(input, init)
  })
  beforeWrapper = fetch
  wrap('W', { action: async (input) => { if (input === 'parent') await fetch('child') } })
  await fetch('parent')
  assert.deepEqual(events, [
    'middleware:parent', 'W:parent', 'middleware:child', 'middleware:grandchild',
    'base:grandchild', 'W:child', 'base:child', 'base:parent',
  ])
}))

await test('older captured fetch inside a wrapper is explicitly transport delegation', { timeout: 3000 }, () => fixture(async ({ events, register }) => {
  register()
  const previous = fetch
  globalThis.fetch = async (input, init) => {
    if (input === 'parent') await previous('side-request')
    return previous(input, init)
  }
  await fetch('parent')
  assert.deepEqual(events, ['middleware:parent', 'base:side-request', 'base:parent'])
}))

await test('same registration object has distinct disposer ownership', { timeout: 3000 }, () => fixture(async ({ events }) => {
  const registration = { name: 'same', priority: 1, middleware: async ({ input, init, next }) => {
    events.push(`same:${input}`)
    return next(input, init)
  } }
  const first = registerFetchMiddleware(registration)
  const second = registerFetchMiddleware(registration)
  try {
    first()
    await fetch('root')
    assert.deepEqual(events, ['same:root', 'base:root'])
    second()
    await fetch('after')
    assert.deepEqual(events.slice(-1), ['base:after'])
  } finally {
    first()
    second()
  }
}))

await test('distinct same-name replacements and in-flight snapshots remain valid', { timeout: 3000 }, () => fixture(async ({ events, register }) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const old = register('same', 1, async ({ input, init, next }) => { await gate; return next(input, init) })
  const inFlight = fetch('old')
  const replacement = register('same', 1)
  old()
  await fetch('new')
  replacement()
  release()
  await inFlight
  assert.deepEqual(events, ['same:old', 'same:new', 'base:new', 'base:old'])
}))

await test('accessor setter runs once per assignment and restores original hooks', { timeout: 3000 }, () => fixture(async ({ events, base, register, wrap }) => {
  let backing = base
  let assignments = 0
  const descriptor = {
    configurable: true, enumerable: false,
    get() { return backing },
    set(value) { assignments++; backing = value },
  }
  Object.defineProperty(globalThis, 'fetch', descriptor)
  const dispose = register()
  const wrapper = wrap('W', { asynchronous: true })
  await fetch('root')
  dispose()
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'fetch'), descriptor)
  assert.equal(assignments, 1)
  assert.equal(fetch, wrapper)
  await fetch('restored')
  assert.deepEqual(events.slice(-2), ['W:restored', 'base:restored'])
}))

await test('throwing original setter never commits a transport', { timeout: 3000 }, () => fixture(async ({ base, register }) => {
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true, get: () => base, set() { throw new Error('setter refused') },
  })
  const dispose = register()
  const before = fetch
  assert.throws(() => { globalThis.fetch = async () => new Response('wrong') }, /setter refused/)
  assert.equal(fetch, before)
  assert.equal(await (await fetch('root')).text(), 'root')
  dispose()
}))

await test('foreign defineProperty ownership is not overwritten by registration or disposal', { timeout: 3000 }, () => fixture(async ({ register }) => {
  const first = register('A')
  const captured = fetch
  const foreign = async () => new Response('foreign')
  const descriptor = { value: foreign, configurable: true, enumerable: true, writable: false }
  Object.defineProperty(globalThis, 'fetch', descriptor)
  const second = register('B')
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'fetch'), descriptor)
  first()
  second()
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'fetch'), descriptor)
  assert.equal(ensureFetchPipeline().installed, false)
  assert.equal(await (await captured('old')).text(), 'old')
  const third = register('C')
  assert.equal(await (await fetch('next')).text(), 'foreign')
  third()
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'fetch'), descriptor)
}))

await test('foreign accessor flag changes are preserved on disposal', { timeout: 3000 }, () => fixture(async ({ register }) => {
  const dispose = register()
  const owned = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  const changed = { ...owned, enumerable: !owned.enumerable }
  Object.defineProperty(globalThis, 'fetch', changed)
  dispose()
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'fetch'), changed)
  assert.equal(ensureFetchPipeline().installed, false)
}))

await test('reinstallation adopts a new external wrapper instead of stale transport', { timeout: 3000 }, () => fixture(async ({ events, register, wrap }) => {
  const first = register('A')
  wrap('W1')
  first()
  wrap('W2')
  const second = register('B')
  await fetch('root')
  assert.deepEqual(events, ['B:root', 'W2:root', 'W1:root', 'base:root'])
  second()
}))

await test('module copies share registration state and transport generations', { timeout: 3000 }, () => fixture(async ({ events, register, wrap }) => {
  register('A')
  wrap('W1')
  const copyUrl = new URL(libUrl)
  copyUrl.searchParams.set('pipeline-copy', '2')
  const copy = await import(copyUrl.href)
  assert.equal(copy.ensureFetchPipeline(), ensureFetchPipeline())
  const dispose = copy.registerFetchMiddleware({ name: 'B', priority: 2, middleware: async ({ input, init, next }) => {
    events.push(`B:${input}`)
    return next(input, init)
  } })
  try {
    wrap('W2')
    await fetch('root')
    assert.deepEqual(events, ['A:root', 'B:root', 'W2:root', 'W1:root', 'base:root'])
  } finally { dispose() }
}))

await test('active legacy pipeline fails explicitly without modifying its state', { timeout: 3000 }, () => fixture(async ({ base }) => {
  const legacy = { installed: true, middlewares: [], getUnderlyingFetch: () => base, setUnderlyingFetch() {} }
  globalThis[pipelineKey] = legacy
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  assert.throws(() => registerFetchMiddleware({ name: 'A', priority: 1, middleware: ({ input, init, next }) => next(input, init) }), /legacy.*restart DSH/)
  assert.equal(globalThis[pipelineKey], legacy)
  assert.equal(legacy.middlewares.length, 0)
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'fetch'), descriptor)
}))

await test('non-configurable installation failure rolls back registration', { timeout: 3000 }, () => {
  const code = [
    "import assert from 'node:assert/strict'",
    `const { registerFetchMiddleware, ensureFetchPipeline } = await import(${JSON.stringify(libUrl)})`,
    "const original = async () => new Response('base')",
    "Object.defineProperty(globalThis, 'fetch', { value: original, configurable: false, writable: false })",
    "assert.throws(() => registerFetchMiddleware({ name: 'A', priority: 1, middleware: ({ input, init, next }) => next(input, init) }), /non-configurable/)",
    "assert.equal(ensureFetchPipeline().middlewares.length, 0)",
    "assert.equal(ensureFetchPipeline().installed, false)",
    "assert.equal(globalThis.fetch, original)",
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 2500, encoding: 'utf8' })
  // A failed child exits non-zero. Node's exit code is null when a Windows
  // spawnSync hit times out or otherwise had no exited process; retain stderr.
  assert.equal(child.status, 0, `${child.error ?? ''}\n${child.stderr}`)
})

await test('readonly data descriptor remains readonly and restores exactly', { timeout: 3000 }, () => fixture(async ({ base, register }) => {
  const original = { value: base, configurable: true, enumerable: false, writable: false }
  Object.defineProperty(globalThis, 'fetch', original)
  const dispose = register()
  assert.throws(() => { globalThis.fetch = async () => new Response('wrong') }, TypeError)
  assert.equal(await (await fetch('root')).text(), 'root')
  dispose()
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'fetch'), original)
}))

await test('missing own fetch property is restored without removing inherited transport', { timeout: 3000 }, () => fixture(async ({ base, register }) => {
  const prototype = Object.getPrototypeOf(globalThis)
  const original = Object.getOwnPropertyDescriptor(prototype, 'fetch')
  try {
    Object.defineProperty(prototype, 'fetch', { value: base, configurable: true, writable: true })
    Reflect.deleteProperty(globalThis, 'fetch')
    const dispose = register()
    assert.equal(await (await fetch('root')).text(), 'root')
    dispose()
    assert.equal(Object.hasOwn(globalThis, 'fetch'), false)
    assert.equal(globalThis.fetch, base)
  } finally {
    if (original) Object.defineProperty(prototype, 'fetch', original)
    else Reflect.deleteProperty(prototype, 'fetch')
  }
}))

await test('underlying transport access bypasses middleware but preserves wrapper order', { timeout: 3000 }, () => fixture(async ({ events, register, wrap }) => {
  register()
  wrap('W1', { asynchronous: true })
  wrap('W2', { asynchronous: true })
  await ensureFetchPipeline().getUnderlyingFetch()('raw')
  assert.deepEqual(events, ['W2:raw', 'W1:raw', 'base:raw'])
}))

await test('inactive legacy state upgrades in place and adopts the actual baseline', { timeout: 3000 }, () => fixture(async ({ events, base, register, wrap }) => {
  const legacy = { installed: false, middlewares: [], getUnderlyingFetch: () => base, setUnderlyingFetch() {} }
  globalThis[pipelineKey] = legacy
  wrap('W')
  const dispose = register()
  assert.equal(ensureFetchPipeline(), legacy)
  await fetch('root')
  assert.deepEqual(events, ['middleware:root', 'W:root', 'base:root'])
  const previousFacade = fetch
  wrap('after-upgrade', { asynchronous: true })
  assert.notEqual(fetch, previousFacade)
  events.length = 0
  await fetch('updated')
  assert.deepEqual(events, ['middleware:updated', 'after-upgrade:updated', 'W:updated', 'base:updated'])
  events.length = 0
  await ensureFetchPipeline().getUnderlyingFetch()('raw')
  assert.deepEqual(events, ['after-upgrade:raw', 'W:raw', 'base:raw'])
  dispose()
}))
