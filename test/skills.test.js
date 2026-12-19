import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { Config as SharedConfig, readConfig } from '../lib/config.js'
import { resolveModules, toSlash } from '../lib/paths.js'
import { MODULE_HEADING, PIPELINE_HEADING } from '../lib/inject.js'
import { createSkillProvider } from '../lib/skills.js'
import * as host from '../lib/index.js'

const { Config, apply } = host
const root = fileURLToPath(new URL('./fixtures/plugin/', import.meta.url))
const pluginRoot = fileURLToPath(new URL('../', import.meta.url))
const make = (cfg, extra = {}) => createSkillProvider({
  name: 'dsh-slice-pipeline', pluginRoot: root, getConfig: () => cfg, ...extra
})
const names = async (p) => (await p.list({})).map((c) => c.name).sort()
const candidate = async (p, name) => (await p.list({})).find((c) => c.name === name)

function makeContext() {
  const handlers = {}
  const state = { invalidations: 0 }
  const ctx = {
    skills: {
      registerProvider(create) {
        state.provider = create({
          signal: new AbortController().signal,
          invalidate: () => { state.invalidations++ }
        })
        return () => {}
      }
    },
    on(event, fn) { (handlers[event] ??= []).push(fn); return () => {} },
    inject() {},
    get() {},
    logger: { warn() {} }
  }
  return { ctx, handlers, state }
}

test('list hides disabled modules and keeps unknown skill dirs', async () => {
  assert.deepEqual(await names(make(readConfig({}))), ['custom-extra', 'slice-diagrams', 'slice-review'])
  const disabled = readConfig({ modules: { diagrams: { enabled: false } } })
  assert.deepEqual(await names(make(disabled)), ['custom-extra', 'slice-review'])
})

test('get returns undefined for a disabled module', async () => {
  const c = await candidate(make(readConfig({})), 'slice-diagrams')
  const p = make(readConfig({ modules: { diagrams: { enabled: false } } }))
  assert.equal(await p.get(c, {}), undefined)
})

test('get appends the module block and reports missing docs', async () => {
  const p = make(readConfig({}))
  const review = await p.get(await candidate(p, 'slice-review'), {})
  assert.ok(review.content.startsWith('review body\n'))
  assert.ok(review.content.includes(MODULE_HEADING))
  assert.ok(review.content.includes('状态：missingDoc'))
  assert.ok(review.content.includes('（缺失）'))
  assert.ok(review.content.includes(toSlash(join(root, 'docs/review/review-standard.md'))))
  const diagrams = await p.get(await candidate(p, 'slice-diagrams'), {})
  assert.ok(diagrams.content.startsWith('diagrams body\n'))
  assert.ok(diagrams.content.includes(MODULE_HEADING))
  assert.ok(diagrams.content.includes('状态：ok'))
  assert.ok(diagrams.content.includes(toSlash(join(root, 'docs/diagrams/standard.md'))))
  assert.ok(diagrams.content.includes(toSlash(join(root, 'docs/INDEX.md'))))
})

test('unknown skills get no injected block', async () => {
  const p = make(readConfig({}), { resolve: () => { throw new Error('must not resolve') } })
  const skill = await p.get(await candidate(p, 'custom-extra'), {})
  assert.equal(skill.content.trim(), 'extra body')
  assert.equal(skill.content.includes(PIPELINE_HEADING), false)
  assert.equal(skill.content.includes(MODULE_HEADING), false)
})

test('a failing resolver degrades to a warning block', async () => {
  const p = make(readConfig({}), { resolve: async () => { throw new Error('boom') } })
  const skill = await p.get(await candidate(p, 'slice-diagrams'), {})
  assert.equal(skill.content, 'diagrams body\n\n\n' + PIPELINE_HEADING +
    '\n\n- 警告：配置注入失败：boom\n')
})

test('apply invalidates the catalog on loader/volatile-update', async () => {
  const { ctx, handlers, state } = makeContext()
  await apply(ctx, Config({}))
  handlers['loader/volatile-update'].forEach((fn) => fn([['modules', 'diagrams', 'enabled']]))
  assert.equal(state.invalidations, 1)
  assert.equal(state.provider.name, 'dsh-slice-pipeline')
})

test('discovery and get preserve the candidate and skill fields', async () => {
  const p = make(readConfig({}))
  const c = await candidate(p, 'slice-diagrams')
  const common = {
    name: 'slice-diagrams', description: 'Diagrams fixture skill',
    whenToUse: 'When drawing a diagram',
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'custom', provider: 'dsh-slice-pipeline',
    path: join(root, 'skills/slice-diagrams/SKILL.md'),
    metadata: {
      name: 'slice-diagrams', description: 'Diagrams fixture skill',
      whenToUse: 'When drawing a diagram'
    }
  }
  assert.deepEqual(c, { ...common, rank: 550, locator: join(root, 'skills/slice-diagrams') })
  const skill = await p.get(c, {})
  assert.deepEqual(skill, {
    ...common, resourceBase: { kind: 'directory', path: c.locator }, content: skill.content
  })
  assert.ok(skill.content.startsWith('diagrams body\n'))
})

test('list and get tolerate absent options and honor cancellation', async () => {
  const p = make(readConfig({}))
  assert.deepEqual((await p.list()).map((c) => c.name).sort(), await names(p))
  const c = await candidate(p, 'slice-diagrams')
  assert.ok((await p.get(c)).content.includes(MODULE_HEADING))
  const controller = new AbortController()
  controller.abort()
  assert.deepEqual(await p.list({ signal: controller.signal }), [])
  assert.equal(await p.get(c, { signal: controller.signal }), undefined)
  assert.equal(await p.get({ ...c, path: join(root, 'missing-SKILL.md') }), undefined)
})

test('enable filtering reads current config and keys off the directory, not candidate name', async () => {
  let config = readConfig({})
  const p = make(config, { getConfig: () => config })
  const c = await candidate(p, 'slice-diagrams')
  config = readConfig({ modules: { diagrams: { enabled: false } } })
  assert.deepEqual(await names(p), ['custom-extra', 'slice-review'])
  assert.equal(await p.get({ ...c, name: 'custom-extra' }), undefined)
  config.modules.diagrams.enabled = 'true'
  assert.deepEqual(await names(p), ['custom-extra', 'slice-review'])
  config.modules.diagrams.enabled = true
  assert.ok((await p.get(c)).content.includes('状态：ok'))
})

test('slice-module uses the same plugin root for resolution and rendering with plain config', async () => {
  const config = readConfig({
    budget: { fixRounds: 0 },
    modules: { review: { enabled: false } },
    aiOutRoot: 'D:/AIOut/modules'
  })
  const exists = async () => false
  let calls = 0
  const p = make(config, {
    pluginRoot,
    exists,
    resolve: async (received, options) => {
      calls++
      assert.equal(received, config)
      assert.equal(options.pluginRoot, pluginRoot)
      assert.equal(options.exists, exists)
      return resolveModules(received, options)
    }
  })
  const skill = await p.get(await candidate(p, 'slice-module'))
  assert.equal(calls, 1)
  const block = skill.content.slice(skill.content.lastIndexOf(PIPELINE_HEADING))
  assert.ok(block.startsWith(PIPELINE_HEADING))
  assert.equal(skill.content.includes(MODULE_HEADING), false)
  assert.ok(block.includes(toSlash(join(pluginRoot, 'docs/INDEX.md'))))
  assert.ok(block.includes('- 每个 Slice 的预算：最多修 0 轮、最多派发 10 次'))
  assert.ok(block.includes('- 模块根目录：`D:/AIOut/modules`（调用时传 module 模块名即可）'))
  assert.equal(block.includes('```json'), false)
})

test('renderer failures also degrade to the warning block', async () => {
  const p = make(readConfig({}), { resolve: async () => ({}) })
  const skill = await p.get(await candidate(p, 'slice-diagrams'))
  assert.ok(skill.content.startsWith('diagrams body\n\n\n' + PIPELINE_HEADING))
  assert.ok(skill.content.includes('- 警告：配置注入失败：'))
})

test('non-Error resolver failures keep a readable warning', async () => {
  const p = make(readConfig({}), { resolve: () => { throw 'boom' } })
  const skill = await p.get(await candidate(p, 'slice-diagrams'))
  assert.ok(skill.content.includes('配置注入失败：boom'))
})

test('a CRLF SKILL.md parses the same as an LF one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slice-skill-crlf-'))
  try {
    await mkdir(join(dir, 'skills', 'custom-extra'), { recursive: true })
    const lines = [
      '---', 'name: custom-extra', 'description: Extra fixture skill',
      'whenToUse: When testing unknown skills', '---', 'extra body', ''
    ]
    await writeFile(join(dir, 'skills', 'custom-extra', 'SKILL.md'), lines.join('\r\n'))
    const crlfProvider = createSkillProvider({
      name: 'dsh-slice-pipeline', pluginRoot: dir, getConfig: () => readConfig({})
    })
    const parsed = await crlfProvider.get(await candidate(crlfProvider, 'custom-extra'), {})
    assert.equal(parsed.content, 'extra body\n')
    assert.equal(parsed.content.includes('\r'), false)
    const lfProvider = make(readConfig({}))
    const expected = await lfProvider.get(await candidate(lfProvider, 'custom-extra'), {})
    assert.equal(parsed.content, expected.content)
    assert.equal(parsed.description, expected.description)
    assert.equal(parsed.whenToUse, expected.whenToUse)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host exports stay stable and use the shared schema', () => {
  assert.deepEqual(Object.keys(host).sort(), [
    'Config', 'apply', 'default', 'inject',
    'installDeliveryPilotHost', 'installExternalDeliveryPilot', 'name'
  ])
  assert.equal(Config, SharedConfig)
  assert.equal(typeof host.installDeliveryPilotHost, 'function')
  assert.equal(typeof host.installExternalDeliveryPilot, 'function')
  assert.deepEqual(host.inject, ['skills', 'llm'])
  assert.equal(host.name, 'dsh-slice-pipeline')
  // The isolated pilot installers stay named exports only: the default plugin entry never installs them.
  assert.deepEqual(host.default, { Config, apply, inject: host.inject, name: host.name })
})

test('apply reads volatile leaves as plain config before and after settings saves', async () => {
  let enabled = true
  let rounds = 2
  let route = 'provider/initial'
  const raw = Config({})
  raw.modules.sliceModule.enabled = { get: () => enabled }
  raw.budget.fixRounds = { get: () => rounds }
  raw.roles.designer = { get: () => route }
  const { ctx, handlers, state } = makeContext()
  await apply(ctx, raw)
  const c = await candidate(state.provider, 'slice-module')
  const initial = await state.provider.get(c)
  assert.ok(initial.content.includes('- 角色模型：designer → provider/initial（推理档位：模型默认）'))
  assert.ok(initial.content.includes('- 每个 Slice 的预算：最多修 2 轮、最多派发 10 次'))
  enabled = false
  handlers['loader/volatile-update'].forEach((fn) => fn())
  assert.equal(state.invalidations, 1)
  assert.equal((await state.provider.list()).some((item) => item.name === 'slice-module'), false)
  assert.equal(await state.provider.get(c), undefined)
  enabled = true
  rounds = 0
  route = 'provider/updated'
  handlers['loader/volatile-update'].forEach((fn) => fn())
  const updated = await state.provider.get(c)
  assert.equal(state.invalidations, 2)
  assert.ok(updated.content.includes('- 每个 Slice 的预算：最多修 0 轮、最多派发 10 次'))
  assert.ok(updated.content.includes('- 角色模型：designer → provider/updated（推理档位：模型默认）'))
})
