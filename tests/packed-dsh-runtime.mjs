/** Load the installed DSH production adapter without booting the app or reading account state. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { builtinModules, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

export async function loadPackedDshRuntime(asarPath) {
  assert.equal(typeof registerHooks, 'function', 'Optional packed-runtime verification requires Node 24+')
  const fd = fs.openSync(asarPath, 'r')
  const header = Buffer.alloc(16)
  fs.readSync(fd, header, 0, header.length, 0)
  const jsonSize = header.readUInt32LE(12)
  assert(jsonSize > 0 && jsonSize < 64 * 1024 * 1024, 'Invalid ASAR manifest size')
  const manifest = Buffer.alloc(jsonSize)
  fs.readSync(fd, manifest, 0, jsonSize, 16)
  const tree = JSON.parse(manifest.toString('utf8'))
  const dataOffset = 16 + jsonSize + ((4 - jsonSize % 4) % 4)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-parity-runtime-'))
  const rootUrl = pathToFileURL(`${root}${path.sep}`).href
  const packages = new Map()
  let fileCount = 0
  let hooks
  let closed = false

  function nodeAt(virtualPath) {
    let node = tree
    for (const part of virtualPath.split('/').filter(Boolean)) node = node?.files?.[part]
    assert(node, `Installed DSH runtime has no ${virtualPath}`)
    return node
  }

  function readVirtual(virtualPath, node = nodeAt(virtualPath)) {
    if (node.unpacked) return fs.readFileSync(path.join(`${asarPath}.unpacked`, ...virtualPath.split('/')))
    assert(Number.isSafeInteger(node.size) && node.size >= 0, `Invalid runtime file ${virtualPath}`)
    const buffer = Buffer.alloc(node.size)
    fs.readSync(fd, buffer, 0, node.size, dataOffset + Number(node.offset))
    return buffer
  }

  function extract(node, virtualPath, destination, ancestors = new Set()) {
    assert(++fileCount < 25000, 'Packed runtime extraction exceeded its bound')
    assert(destination === root || destination.startsWith(`${root}${path.sep}`), 'Runtime output escaped its temporary root')
    if (node.link) {
      assert(!ancestors.has(virtualPath), 'Cyclic ASAR link')
      const visited = new Set(ancestors).add(virtualPath)
      const target = path.posix.normalize(node.link)
      extract(nodeAt(target), target, destination, visited)
    } else if (node.files) {
      fs.mkdirSync(destination, { recursive: true })
      for (const [name, child] of Object.entries(node.files)) {
        extract(child, `${virtualPath}/${name}`, path.resolve(destination, name), ancestors)
      }
    } else {
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.writeFileSync(destination, readVirtual(virtualPath, node))
    }
  }

  function ensurePackage(name) {
    if (packages.has(name)) return
    assert(packages.size < 45, 'Packed runtime import graph exceeded its package bound')
    const virtual = `node_modules/${name}`
    const destination = path.join(root, 'node_modules', ...name.split('/'))
    extract(nodeAt(virtual), virtual, destination)
    const metadata = JSON.parse(fs.readFileSync(path.join(destination, 'package.json'), 'utf8'))
    packages.set(name, metadata.version)
  }

  function packageName(specifier) {
    if (specifier.startsWith('@')) return specifier.split('/').slice(0, 2).join('/')
    return specifier.split('/')[0]
  }

  function cleanup() {
    if (closed) return
    closed = true
    hooks?.deregister()
    fs.closeSync(fd)
    fs.rmSync(root, { recursive: true, force: true })
  }

  try {
    ensurePackage('@deepseek-ai/dsh-llm-pi-ai')
    hooks = registerHooks({ resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(rootUrl) && !builtinModules.includes(specifier) && !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.includes(':') && !specifier.startsWith('#')) {
        ensurePackage(packageName(specifier))
      }
      return nextResolve(specifier, context)
    } })
    const adapterModule = await import(pathToFileURL(path.join(root, 'node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js')).href)
    const apiModule = await import(pathToFileURL(path.join(root, 'node_modules/@earendil-works/pi-ai/dist/api/openai-responses.lazy.js')).href)
    return { PiAiAdapter: adapterModule.PiAiAdapter, openAIResponsesApi: apiModule.openAIResponsesApi, packages, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}
