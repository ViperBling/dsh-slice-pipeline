import test from 'node:test'
import assert from 'node:assert/strict'
import { MODULE_DEFS, MODULE_KEYS, ROLE_KEYS, readConfig } from '../lib/config.js'
import { buildTuiSection, registerTuiSettings, PATH_HINT, LEGACY_CONTENT_HINT } from '../lib/tui.js'
import { DESKTOP_CONFIG } from './helpers/fixtures.js'

const fakeLlm = {
  listProviders: () => [{ id: 'p', name: 'P' }],
  listModels: async () => [{ id: 'm' }],
  resolveModelInfo: async () => ({ reasoning: { defaultEffort: 'high' } })
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
}

test('one page group per module in order', () => {
  const section = buildTuiSection([], readConfig({}))
  assert.deepEqual(section.groups.map((group) => [group.id, group.mode]), MODULE_KEYS.map((key) => [key, 'page']))
  assert.deepEqual(section.groups.map((group) => group.title), MODULE_KEYS.map((key) => MODULE_DEFS[key].title))
  assert.equal(section.ns, 'dsh-slice-pipeline')
  assert.equal(section.title, 'Slice Pipeline')
})

test('root keeps roles, the module-flow settings and the convergence reminder; reviewStandard lives in review', () => {
  const section = buildTuiSection([], readConfig({}))
  const root = section.fields.filter((field) => !field.group).map((field) => field.path.join('.'))
  assert.deepEqual(root, [
    'roles.default', 'roles.designer', 'roles.task', 'roles.reviewer',
    'convergenceReminderMinutes', 'aiOutRoot',
    'budget.fixRounds', 'budget.dispatches', 'snapshotWarnMB',
    'reviewTiers.high.route', 'reviewTiers.high.effort',
    'reviewTiers.standard.route', 'reviewTiers.standard.effort',
    'reviewTiers.light.route', 'reviewTiers.light.effort',
    'focusDir', 'focusRules', 'p4CodeExtensions', 'plainWords',
    'externalAgents.timeoutMinutes', 'externalAgents.firstResponseTimeoutMinutes', 'externalAgents.effortLevel',
    'externalAgents.designer.enabled', 'externalAgents.designer.cli', 'externalAgents.designer.model',
    'externalAgents.reviewer.enabled', 'externalAgents.reviewer.cli', 'externalAgents.reviewer.model'
  ])
  assert.equal(section.fields.find((field) => field.path.join('.') === 'reviewStandard').group, 'review')
})

test('module-flow number fields are numbers', () => {
  const section = buildTuiSection([], readConfig({}))
  for (const path of ['convergenceReminderMinutes', 'budget.fixRounds', 'budget.dispatches', 'snapshotWarnMB']) {
    assert.equal(section.fields.find((item) => item.path.join('.') === path).kind, 'number', path)
  }
})

test('module-flow text fields format and parse list values', () => {
  const section = buildTuiSection([], readConfig({}))
  const field = (path) => section.fields.find((item) => item.path.join('.') === path)
  const focusRules = field('focusRules')
  assert.equal(
    focusRules.format(['**/*.shader => shader', 'Editor/** => editor-tool']),
    '**/*.shader => shader; Editor/** => editor-tool'
  )
  assert.deepEqual(
    focusRules.parse('**/*.shader => shader; Editor/** => editor-tool'),
    { kind: 'set', value: ['**/*.shader => shader', 'Editor/** => editor-tool'] }
  )
  assert.equal(focusRules.parse('not a rule'), undefined)
  assert.deepEqual(focusRules.parse('   '), { kind: 'clear' })
  const extensions = field('p4CodeExtensions')
  assert.equal(extensions.format(['.cs', '.shader']), '.cs .shader')
  assert.deepEqual(extensions.parse('cs shader'), { kind: 'set', value: ['.cs', '.shader'] })
  assert.equal(extensions.parse('cs bad/name'), undefined)
  const words = field('plainWords')
  assert.equal(words.format(['落盘', '兜底']), '落盘、兜底')
  assert.deepEqual(words.parse('落盘, 兜底'), { kind: 'set', value: ['落盘', '兜底'] })
  const tier = field('reviewTiers.high.route')
  assert.deepEqual(tier.options[0], { value: '', label: '跟 reviewer 角色' })
  const aiOutRoot = field('aiOutRoot')
  assert.equal(aiOutRoot.label, '备用模块根目录（可选，留空默认放项目内，可用 ~/ 开头）')
  assert.deepEqual(aiOutRoot.parse(' "C:\\x" '), { kind: 'set', value: 'C:\\x' })
  assert.deepEqual(aiOutRoot.parse(''), { kind: 'clear' })
})

test('external agent timeouts are editable numbers', () => {
  const section = buildTuiSection([], readConfig({}))
  for (const path of ['externalAgents.timeoutMinutes', 'externalAgents.firstResponseTimeoutMinutes']) {
    const field = section.fields.find((item) => item.path.join('.') === path)
    assert.equal(field.kind, 'number', path)
  }
})

test('module groups hold enabled, role and configurable doc paths', () => {
  const section = buildTuiSection([], readConfig({}))
  const of = (group) => section.fields.filter((field) => field.group === group).map((field) => field.path.join('.'))
  assert.deepEqual(of('sliceModule'), ['modules.sliceModule.enabled'])
  assert.deepEqual(of('review'), ['modules.review.enabled', 'modules.review.role', 'reviewStandard'])
  assert.deepEqual(of('diagrams'), [
    'modules.diagrams.enabled', 'modules.diagrams.role', 'modules.diagrams.standardPath'
  ])
})

test('role options show current routes', () => {
  const section = buildTuiSection([], readConfig(DESKTOP_CONFIG))
  const field = section.fields.find((item) => item.path.join('.') === 'modules.review.role')
  assert.deepEqual(field.options.map((option) => option.value), ROLE_KEYS)
  assert.deepEqual(
    field.options.find((option) => option.value === 'reviewer'),
    { value: 'reviewer', label: 'reviewer（paper-anthropic/claude-opus-5-5）' }
  )
})

test('path parse: newline blocks, blank clears, quotes stripped', () => {
  const field = buildTuiSection([], readConfig({})).fields.find((item) => item.path.join('.') === 'modules.diagrams.standardPath')
  assert.equal(field.parse('a\nb'), undefined)
  assert.deepEqual(field.parse('   '), { kind: 'clear' })
  assert.deepEqual(field.parse('"C:\\r.md"'), { kind: 'set', value: 'C:\\r.md' })
})

test('legacy content is never shown as draft text', () => {
  const field = buildTuiSection([], readConfig({ reviewStandard: '# 规范\n内容' })).fields.find((item) => item.path.join('.') === 'reviewStandard')
  assert.equal(field.format('# 规范\n内容'), '')
  assert.equal(field.hint, LEGACY_CONTENT_HINT)
  assert.deepEqual(
    field.parse('docs/review/review-standard.md'),
    { kind: 'set', value: 'docs/review/review-standard.md' }
  )
})

test('path fields use the path hint for ordinary paths', () => {
  const field = buildTuiSection([], readConfig({})).fields.find((item) => item.path.join('.') === 'modules.diagrams.standardPath')
  assert.equal(field.hint, PATH_HINT)
  assert.equal(field.format('docs/diagrams/standard.md'), 'docs/diagrams/standard.md')
})

test('root role select keeps an unknown current route visible and handles no options', () => {
  const config = readConfig({ roles: { designer: 'gone/model' } })
  const section = buildTuiSection([{ value: 'p/m', label: 'P / M' }], config)
  const field = section.fields.find((item) => item.path.join('.') === 'roles.designer')
  assert.deepEqual(field.options, [
    { value: 'gone/model', label: 'gone/model（当前配置，未检测到）' },
    { value: 'p/m', label: 'P / M' }
  ])
  const empty = buildTuiSection([], readConfig({ roles: { designer: '' } }))
  const emptyField = empty.fields.find((item) => item.path.join('.') === 'roles.designer')
  assert.deepEqual(emptyField.options, [{ value: '', label: '（未检测到可用 provider/model）' }])
})

const DISCOVERY = {
  claude: {
    installed: true,
    options: [{ value: '', label: 'Claude CLI 默认' }, { value: 'sonnet', label: 'sonnet → claude-sonnet-5-5' }],
    current: { model: 'sonnet', envModel: '', aliases: { sonnet: '', opus: '', haiku: '' } },
    problems: []
  },
  antigravity: {
    installed: true,
    options: [{ value: '', label: 'AntiGravity 默认模型' }],
    current: { model: '' },
    problems: [],
    families: [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        defaultModelId: '',
        tiers: [
          { id: 'low', label: 'Low', value: 'gemini-4-neon-low' },
          { id: 'high', label: 'High', value: 'gemini-4-neon-high' }
        ]
      },
      { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', defaultModelId: 'gemini-pro-orchestrator', tiers: [] }
    ]
  }
}

function makeTuiContext() {
  const listeners = {}
  const ctx = {
    get: () => fakeLlm,
    logger: { warn() {} },
    on(event, fn) {
      (listeners[event] ??= []).push(fn)
      return () => {
        listeners[event] = listeners[event].filter((item) => item !== fn)
      }
    }
  }
  return { ctx, listeners }
}

test('re-registers on both update events and cleans up', async () => {
  const { ctx, listeners } = makeTuiContext()
  const registered = []
  let disposed = 0
  const tuiSettings = {
    register(section) {
      registered.push(section)
      return () => { disposed++ }
    }
  }
  const dispose = registerTuiSettings(ctx, tuiSettings, () => readConfig({}), { discover: async () => null })
  await settle()
  assert.equal(registered.length, 1)
  listeners['loader/volatile-update'].forEach((fn) => fn())
  await settle()
  assert.equal(registered.length, 2)
  listeners['llm/adapters-updated'].forEach((fn) => fn())
  await settle()
  assert.equal(registered.length, 3)
  assert.equal(disposed, 2)
  dispose()
  assert.equal(listeners['loader/volatile-update'].length, 0)
  assert.equal(listeners['llm/adapters-updated'].length, 0)
  assert.equal(disposed, 3)
})

test('apply wires the native TUI settings seam with plain config', async () => {
  const { apply } = await import('../lib/index.js')
  const handlers = {}
  let section
  let dispose
  let disposed = 0
  const ctx = {
    skills: {
      registerProvider(create) {
        create({ signal: new AbortController().signal, invalidate() {} })
        return () => {}
      }
    },
    on(event, fn) {
      (handlers[event] ??= []).push(fn)
      return () => {}
    },
    inject(services, callback) {
      if (services[0] === 'tools') return
      if (services[0] === 'webServer') return
      assert.deepEqual(services, ['tuiSettingsSections'])
      callback({
        tuiSettingsSections: {
          register(value) {
            section = value
            return () => { disposed++ }
          }
        },
        effect(create, label) {
          assert.equal(label, 'dsh-slice-pipeline: tui settings section')
          dispose = create()
        }
      })
    },
    get(name) {
      // The section reads discovery through the host seam; a stub keeps the
      // test away from the real CLIs on this machine.
      if (name === 'externalCliDiscovery') return async () => DISCOVERY
      return {
        listProviders: () => [{ id: 'provider', name: 'Provider' }],
        listModels: async () => [{ id: 'model', name: 'Model' }],
        resolveModelInfo: async () => ({ reasoning: { defaultEffort: 'max' } })
      }
    },
    logger: { warn() {} }
  }
  await apply(ctx, { roles: { designer: { get: () => 'provider/model' } } })
  await settle()
  assert.equal(section.ns, 'dsh-slice-pipeline')
  assert.equal(section.title, 'Slice Pipeline')
  assert.equal(section.fields.length, 35)
  const designer = section.fields.find((field) => field.path.join('.') === 'roles.designer')
  assert.deepEqual(designer.options, [{ value: 'provider/model', label: 'Provider / Model · max' }])
  const focusRules = section.fields.find((field) => field.path.join('.') === 'focusRules')
  assert.equal(focusRules.format(['**/*.shader => shader']), '**/*.shader => shader')
  handlers['llm/adapters-updated'].forEach((fn) => fn())
  await settle()
  assert.equal(disposed, 1)
  dispose()
  assert.equal(disposed, 2)
})

test('both roles carry their own CLI and model fields, and a saved model survives an unknown list', () => {
  const config = readConfig({
    externalAgents: {
      designer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon-high' },
      reviewer: { enabled: false, cli: 'claude', model: 'not-in-any-list' }
    }
  })
  const section = buildTuiSection([], config, DISCOVERY)
  const field = (path) => section.fields.find((item) => item.path.join('.') === path)
  assert.deepEqual(field('externalAgents.designer.cli').options, [
    { value: 'claude', label: 'Claude Code（已安装）' },
    { value: 'antigravity', label: 'AntiGravity（已安装）' }
  ])
  // AntiGravity models come from the shared family/tier mapping, never a fixed list.
  assert.deepEqual(field('externalAgents.designer.model').options, [
    { value: '', label: 'AntiGravity 默认模型' },
    { value: 'gemini-4-neon-low', label: 'Gemini 4 Neon · Low' },
    { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon · High' },
    { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' }
  ])
  assert.equal(field('externalAgents.designer.enabled').kind, 'boolean')
  // The Claude role keeps its saved string even when the probe does not list it.
  assert.deepEqual(field('externalAgents.reviewer.model').options, [
    { value: '', label: 'Claude CLI 默认' },
    { value: 'sonnet', label: 'sonnet → claude-sonnet-5-5' },
    { value: 'not-in-any-list', label: 'not-in-any-list（当前保存值，未检测到）' }
  ])
})

test('without a discovery payload the section still renders and keeps every saved value', () => {
  const config = readConfig({ externalAgents: { designer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon-high' } } })
  const section = buildTuiSection([], config, null)
  const field = (path) => section.fields.find((item) => item.path.join('.') === path)
  assert.deepEqual(field('externalAgents.designer.cli').options.map((option) => option.value), ['claude', 'antigravity'])
  assert.deepEqual(field('externalAgents.designer.model').options, [
    { value: '', label: '（未检测到模型清单）' },
    { value: 'gemini-4-neon-high', label: 'gemini-4-neon-high（当前保存值，未检测到）' }
  ])
})

test('the global effort field is one existing setting offered to both CLIs', () => {
  const section = buildTuiSection([], readConfig({}), DISCOVERY)
  const field = section.fields.find((item) => item.path.join('.') === 'externalAgents.effortLevel')
  assert.ok(field, 'the effort field renders')
  assert.equal(field.kind, 'select')
  assert.equal(field.label, '外部 CLI 推理档位（effortLevel；Claude 与 AntiGravity 通用）')
  assert.deepEqual(field.options.map((option) => option.value), ['', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.match(field.options.at(-1).label, /仅 Claude；AntiGravity 将拒绝/)
  assert.match(field.hint, /Claude/)
  assert.match(field.hint, /thought_level/)
  assert.match(field.hint, /不会降档/)
  // A saved value outside the known depths stays selectable instead of being cleared.
  const saved = buildTuiSection([], readConfig({ externalAgents: { effortLevel: 'turbo' } }), DISCOVERY)
  const savedField = saved.fields.find((item) => item.path.join('.') === 'externalAgents.effortLevel')
  assert.equal(savedField.options.at(-1).value, 'turbo')
  assert.match(savedField.options.at(-1).label, /当前保存值/)
})

test('an AntiGravity role hint shows the depth that will really run', () => {
  const hintFor = (external, effortLevel) => {
    const config = readConfig({ externalAgents: { effortLevel, designer: { enabled: true, cli: 'antigravity', ...external } } })
    return buildTuiSection([], config, DISCOVERY).fields
      .find((item) => item.path.join('.') === 'externalAgents.designer.model').hint
  }
  // Nothing configured: the session keeps its own depth.
  assert.match(hintFor({ model: 'gemini-pro-orchestrator' }, ''), /沿用 ACP 原生当前档位/)
  // A model suffix decides the depth.
  assert.match(hintFor({ model: 'gemini-4-neon-high' }, ''), /推理档位：high（来自模型后缀）/)
  // An explicit effort wins and the overridden suffix is named.
  const overridden = hintFor({ model: 'gemini-4-neon-low' }, 'xhigh')
  assert.match(overridden, /推理档位：xhigh（来自全局 effortLevel，已覆盖模型后缀“low”）/)
  // An unsupported depth is a warning, never a quiet downgrade.
  assert.match(hintFor({ model: 'gemini-4-neon' }, 'max'), /不支持该档位.*直接拒绝且不降档/s)
  assert.match(hintFor({ model: 'gemini-4-neon-max' }, ''), /不被 AntiGravity 支持.*直接拒绝且不降档/s)
})

test('the live setup of a base model with a global depth shows that exact depth', () => {
  const config = readConfig({
    externalAgents: {
      effortLevel: 'xhigh',
      designer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon' },
      reviewer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon' }
    }
  })
  const section = buildTuiSection([], config, DISCOVERY)
  const field = (path) => section.fields.find((item) => item.path.join('.') === path)
  assert.equal(field('externalAgents.effortLevel').options.find((option) => option.value === 'xhigh').label, 'xhigh')
  for (const role of ['designer', 'reviewer']) {
    assert.match(field('externalAgents.' + role + '.model').hint, /推理档位：xhigh（来自全局 effortLevel）/, role)
  }
})

test('a Claude role hint keeps its original wording', () => {
  const config = readConfig({ externalAgents: { reviewer: { enabled: true, cli: 'claude', model: 'sonnet' } } })
  const hint = buildTuiSection([], config, DISCOVERY).fields
    .find((item) => item.path.join('.') === 'externalAgents.reviewer.model').hint
  assert.equal(hint, '切换 CLI 不会改写模型；清单里没有的已保存值会原样保留，执行时按原值传递。')
})
