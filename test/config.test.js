import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  Config, ROLE_KEYS, DEFAULT_ROUTE, EXTERNAL_CLI_KEYS, DEFAULT_REVIEW_STANDARD_PATH,
  DEFAULT_CONVERGENCE_REMINDER_MINUTES, DEFAULT_AI_OUT_ROOT, REVIEW_TIER_KEYS, DEFAULT_REVIEW_TIERS,
  FOCUS_RULE_PATTERN, DEFAULT_FOCUS_RULES, DEFAULT_BUDGET, DEFAULT_SNAPSHOT_WARN_MB,
  DEFAULT_P4_CODE_EXTENSIONS, DEFAULT_PLAIN_WORDS, LEGACY_REVIEW_STANDARD_ALIASES, INDEX_PATH,
  MODULE_KEYS, MODULE_DEFS, SKILL_MODULES,
  readValue, readConfig, splitRoute, getConfigPath, parseFocusRule, resolveAiOutRoot
} from '../lib/config.js'
import { ConfigV020 } from './fixtures/config-0.2.0.js'
import { DESKTOP_CONFIG, ROLES, existsFrom, fakeModules } from './helpers/fixtures.js'

const toSlash = (value) => String(value).replaceAll('\\', '/')

test('defaults: every module enabled with its default role and path', () => {
  const c = readConfig(Config({}))
  assert.deepEqual(Object.keys(c.modules), MODULE_KEYS)
  assert.equal(c.reviewStandard, 'docs/review/review-standard.md')
  assert.equal(c.convergenceReminderMinutes, DEFAULT_CONVERGENCE_REMINDER_MINUTES)
  assert.deepEqual(c.modules.sliceModule, { enabled: true })
  assert.deepEqual(c.modules.review, { enabled: true, role: 'reviewer' })
  assert.deepEqual(c.modules.diagrams, { enabled: true, role: 'designer', standardPath: 'docs/diagrams/standard.md' })
})

test('defaults of the module-flow settings', () => {
  const c = readConfig(Config({}))
  // The shipped default is empty: modules live in their own project, not in a plugin-wide root.
  assert.equal(c.aiOutRoot, DEFAULT_AI_OUT_ROOT)
  assert.deepEqual(resolveAiOutRoot(DEFAULT_AI_OUT_ROOT), { path: '', error: null })
  assert.deepEqual(c.reviewTiers, DEFAULT_REVIEW_TIERS)
  assert.equal(c.focusDir, '')
  assert.deepEqual(c.focusRules, DEFAULT_FOCUS_RULES)
  assert.deepEqual(c.budget, DEFAULT_BUDGET)
  assert.equal(c.snapshotWarnMB, DEFAULT_SNAPSHOT_WARN_MB)
  assert.deepEqual(c.p4CodeExtensions, DEFAULT_P4_CODE_EXTENSIONS)
  assert.deepEqual(c.plainWords, DEFAULT_PLAIN_WORDS)
  assert.equal(DEFAULT_PLAIN_WORDS.length, 20)
})

test('module-flow overrides are read back unchanged', () => {
  const c = readConfig(Config({
    aiOutRoot: 'D:/AIOut/modules',
    reviewTiers: { high: { route: 'p/m', effort: 'low' }, standard: { route: 'x/y' }, light: { effort: 'xhigh' } },
    focusDir: 'D:/focus',
    focusRules: ['**/*.lua => engine-runtime'],
    budget: { fixRounds: 0 },
    snapshotWarnMB: 0,
    p4CodeExtensions: ['.lua'],
    plainWords: ['黑话']
  }))
  assert.equal(c.aiOutRoot, 'D:/AIOut/modules')
  assert.deepEqual(c.reviewTiers, {
    high: { route: 'p/m', effort: 'low' },
    standard: { route: 'x/y', effort: '' },
    light: { route: '', effort: 'xhigh' }
  })
  assert.equal(c.focusDir, 'D:/focus')
  assert.deepEqual(c.focusRules, ['**/*.lua => engine-runtime'])
  assert.deepEqual(c.budget, { fixRounds: 0, dispatches: DEFAULT_BUDGET.dispatches })
  assert.equal(c.snapshotWarnMB, 0)
  assert.deepEqual(c.p4CodeExtensions, ['.lua'])
  assert.deepEqual(c.plainWords, ['黑话'])
})

test('schema rejects malformed module-flow settings', () => {
  assert.throws(() => Config({ focusRules: ['bad'] }), /focusRules/)
  assert.throws(() => Config({ focusRules: ['a => B'] }), /focusRules/)
  assert.throws(() => Config({ p4CodeExtensions: ['cs'] }), /p4CodeExtensions/)
  assert.throws(() => Config({ budget: { fixRounds: -1 } }), /fixRounds/)
  assert.throws(() => Config({ budget: { dispatches: 0 } }), /dispatches/)
  assert.throws(() => Config({ reviewTiers: { high: { route: 'noslash' } } }), /reviewTiers/)
})

test('schema accepts empty, home and absolute paths and rejects relative ones', () => {
  for (const value of ['', '~/AIOut/modules', 'D:/AIOut/modules', 'C:\\AIOut\\modules', '/tmp/modules']) {
    assert.doesNotThrow(() => Config({ aiOutRoot: value }), value)
    assert.doesNotThrow(() => Config({ focusDir: value }), value)
  }
  for (const value of ['relative/modules', 'AIOut/modules', '~', 'C:modules']) {
    assert.throws(() => Config({ aiOutRoot: value }), /aiOutRoot/, value)
    assert.throws(() => Config({ focusDir: value }), /focusDir/, value)
  }
})

test('plain words reject blank entries', () => {
  assert.doesNotThrow(() => Config({ plainWords: ['落盘', 'delta'] }))
  assert.throws(() => Config({ plainWords: [''] }), /plainWords/)
  assert.throws(() => Config({ plainWords: ['   '] }), /plainWords/)
})

test('legacy settings are tolerated and no longer take effect', () => {
  const raw = { stages: { plan: ['design'] }, maxFixRounds: 2, agentDispatchMode: 'workflow', designProvenance: 'enforce' }
  assert.doesNotThrow(() => Config(structuredClone(raw)))
  const c = readConfig(Config(structuredClone(raw)))
  assert.deepEqual(c.budget, DEFAULT_BUDGET)
  assert.equal(c.convergenceReminderMinutes, DEFAULT_CONVERGENCE_REMINDER_MINUTES)
  for (const key of ['stages', 'maxFixRounds', 'agentDispatchMode', 'designProvenance']) {
    assert.equal(key in c, false, key)
  }
  assert.doesNotThrow(() => readConfig(raw))
})

test('default-filled module leaves are live refs', () => {
  const live = Config({})
  for (const key of MODULE_KEYS) {
    for (const [field, value] of Object.entries(live.modules[key])) {
      assert.equal(typeof value?.get, 'function', `${key}.${field}`)
    }
  }
})

test('current desktop config parses unchanged', () => {
  const c = readConfig(Config(structuredClone(DESKTOP_CONFIG)))
  assert.deepEqual(c.roles, DESKTOP_CONFIG.roles)
  assert.equal(c.reviewStandard, 'review-standard.md')
  assert.equal(c.aiOutRoot, DEFAULT_AI_OUT_ROOT)
  assert.deepEqual(c.budget, DEFAULT_BUDGET)
})

test('rejects unknown role names', () => {
  assert.throws(() => Config({ modules: { diagrams: { role: 'bogus' } } }))
})

test('convergence reminder accepts 0-60 minutes and defaults to 20', () => {
  assert.equal(readValue(Config({}).convergenceReminderMinutes), 20)
  assert.equal(readValue(Config({ convergenceReminderMinutes: 0 }).convergenceReminderMinutes), 0)
  assert.equal(readValue(Config({ convergenceReminderMinutes: 60 }).convergenceReminderMinutes), 60)
  for (const value of [-1, 61, 1.5]) {
    assert.throws(() => Config({ convergenceReminderMinutes: value }), /convergenceReminderMinutes/)
  }
})

test('readConfig accepts plain values', () => {
  assert.equal(readConfig({ modules: { diagrams: { enabled: false } } }).modules.diagrams.enabled, false)
})

test('0.2.0 schema tolerates the modules key (rollback guard)', () => {
  assert.doesNotThrow(() => ConfigV020({ ...DESKTOP_CONFIG, modules: { planning: { enabled: false } } }))
})

test('MODULE_DEFS invariants', () => {
  assert.deepEqual(Object.keys(MODULE_DEFS), MODULE_KEYS)
  assert.deepEqual(MODULE_KEYS, ['sliceModule', 'review', 'diagrams'])
  assert.deepEqual(MODULE_KEYS.map((k) => MODULE_DEFS[k].role), [null, 'reviewer', 'designer'])
  assert.deepEqual(Object.keys(SKILL_MODULES), ['slice-module', 'slice-review', 'slice-diagrams'])
  assert.deepEqual(Object.values(SKILL_MODULES), MODULE_KEYS)
  assert.deepEqual(MODULE_KEYS.map((k) => Object.keys(MODULE_DEFS[k].docs)), [
    ['guide', 'actions'], ['standard'], ['standard']
  ])
  for (const key of MODULE_KEYS) {
    assert.equal('related' in MODULE_DEFS[key], false, key)
    assert.equal('dispatchGuide' in MODULE_DEFS[key], false, key)
  }
})

test('getConfigPath walks the plain config', () => {
  const c = readConfig({})
  assert.equal(getConfigPath(c, ['modules', 'diagrams', 'standardPath']), 'docs/diagrams/standard.md')
  assert.equal(getConfigPath(c, ['reviewStandard']), 'docs/review/review-standard.md')
  assert.equal(getConfigPath(c, ['modules', 'absent', 'standardPath']), undefined)
  assert.equal(getConfigPath(c, []), c)
})

test('exported role, route and document constants match the contract', () => {
  assert.deepEqual(ROLE_KEYS, ['default', 'designer', 'task', 'reviewer'])
  assert.equal(DEFAULT_ROUTE, 'deepseek-official/deepseek-flash')
  assert.equal(DEFAULT_REVIEW_STANDARD_PATH, 'docs/review/review-standard.md')
  assert.deepEqual(LEGACY_REVIEW_STANDARD_ALIASES, ['review-standard.md', './review-standard.md'])
  assert.equal(INDEX_PATH, 'docs/INDEX.md')
  assert.equal(DEFAULT_AI_OUT_ROOT, '')
  assert.deepEqual(REVIEW_TIER_KEYS, ['high', 'standard', 'light'])
  assert.deepEqual(DEFAULT_REVIEW_TIERS, {
    high: { route: '', effort: 'max' },
    standard: { route: '', effort: '' },
    light: { route: '', effort: 'medium' }
  })
  assert.ok(FOCUS_RULE_PATTERN instanceof RegExp)
  assert.equal(DEFAULT_FOCUS_RULES.length, 7)
  assert.deepEqual(DEFAULT_BUDGET, { fixRounds: 2, dispatches: 10 })
  assert.equal(DEFAULT_SNAPSHOT_WARN_MB, 500)
  assert.deepEqual(DEFAULT_P4_CODE_EXTENSIONS, ['.cs', '.shader', '.hlsl', '.cginc', '.compute', '.asmdef', '.asmref'])
  assert.equal(DEFAULT_PLAIN_WORDS.length, 20)
})

test('external role settings accept both CLIs and keep their old defaults', () => {
  assert.deepEqual(EXTERNAL_CLI_KEYS, ['claude', 'antigravity'])
  const defaults = readConfig(Config({}))
  assert.deepEqual(defaults.externalAgents.designer, { enabled: false, cli: 'claude', model: '' })
  assert.deepEqual(defaults.externalAgents.reviewer, { enabled: false, cli: 'claude', model: '' })
  const chosen = readConfig(Config({ externalAgents: { designer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon-high' } } }))
  assert.deepEqual(chosen.externalAgents.designer, { enabled: true, cli: 'antigravity', model: 'gemini-4-neon-high' })
  assert.deepEqual(chosen.externalAgents.reviewer, { enabled: false, cli: 'claude', model: '' })
  assert.throws(() => Config({ externalAgents: { designer: { cli: 'gemini' } } }), /cli/)
})

test('parseFocusRule splits a glob and a focus name', () => {
  assert.deepEqual(parseFocusRule('**/*.shader => shader'), { glob: '**/*.shader', focus: 'shader' })
  assert.deepEqual(parseFocusRule('  Editor/**   =>   editor-tool  '), { glob: 'Editor/**', focus: 'editor-tool' })
  for (const bad of ['', 'no arrow', '**/*.shader =>', '=> shader', 'a => B', 'a => b c']) {
    assert.equal(parseFocusRule(bad), null, bad)
  }
})

test('resolveAiOutRoot expands ~/ and requires an absolute path', () => {
  assert.deepEqual(resolveAiOutRoot(''), { path: '', error: null })
  assert.deepEqual(resolveAiOutRoot('   '), { path: '', error: null })
  assert.deepEqual(resolveAiOutRoot('~/AIOut/modules'), { path: toSlash(join(homedir(), 'AIOut/modules')), error: null })
  assert.deepEqual(resolveAiOutRoot('D:/AIOut/modules'), { path: 'D:/AIOut/modules', error: null })
  assert.deepEqual(resolveAiOutRoot('relative/modules'), { path: '', error: '必须是绝对路径或以 ~/ 开头' })
  assert.deepEqual(resolveAiOutRoot('~'), { path: '', error: '必须是绝对路径或以 ~/ 开头' })
})

test('array settings are returned as copies, not the shared defaults', () => {
  const first = readConfig({})
  first.focusRules.push('**/*.lua => engine-runtime')
  first.p4CodeExtensions.push('.lua')
  first.plainWords.push('黑话')
  const second = readConfig({})
  assert.deepEqual(second.focusRules, DEFAULT_FOCUS_RULES)
  assert.deepEqual(second.p4CodeExtensions, DEFAULT_P4_CODE_EXTENSIONS)
  assert.deepEqual(second.plainWords, DEFAULT_PLAIN_WORDS)
  assert.deepEqual(first.reviewTiers, DEFAULT_REVIEW_TIERS)
})

test('plain and volatile fields preserve overrides and fall back only when nullish', () => {
  const raw = structuredClone(readConfig(Config({})))
  raw.convergenceReminderMinutes = 0
  raw.aiOutRoot = 'D:/AIOut/modules'
  raw.reviewTiers = {
    high: { route: 'p/m', effort: '' },
    standard: { route: '', effort: 'low' },
    light: { route: 'p/m', effort: '' }
  }
  raw.focusDir = 'D:/focus'
  raw.focusRules = ['**/*.lua => engine-runtime']
  raw.budget = { fixRounds: 0, dispatches: 1 }
  raw.snapshotWarnMB = 0
  raw.p4CodeExtensions = ['.lua']
  raw.plainWords = ['黑话']
  raw.reviewStandard = ''
  raw.modules = {}
  for (const key of MODULE_KEYS) {
    raw.modules[key] = { enabled: false }
    if (MODULE_DEFS[key].role !== null) raw.modules[key].role = 'reviewer'
    for (const doc of Object.values(MODULE_DEFS[key].docs)) {
      if (doc.configPath?.[0] === 'modules') raw.modules[key][doc.configPath[2]] = ''
    }
  }
  const live = Config(structuredClone(raw))
  assert.deepEqual(readConfig(live), raw)
  assert.deepEqual(readConfig(raw), raw)
  for (const key of MODULE_KEYS) {
    for (const field of Object.values(live.modules[key])) assert.equal(typeof field.get, 'function')
  }
  assert.deepEqual(readConfig(null), readConfig(Config({})))
  assert.deepEqual(readConfig({ modules: { planning: { enabled: null, role: null, standardPath: null } } }), readConfig({}))
})

test('readValue reads live refs and leaves plain values unchanged', () => {
  assert.equal(readValue(Config({}).snapshotWarnMB), 500)
  for (const value of [undefined, null, false, 0, '', 'route', { get: 'plain' }]) assert.equal(readValue(value), value)
})

test('splitRoute splits only the first slash and handles missing models', () => {
  for (const [key, role] of Object.entries(ROLES)) {
    assert.deepEqual(splitRoute(`${role.provider}/${role.model}`), role, key)
  }
  assert.deepEqual(splitRoute('provider/group/model'), { provider: 'provider', model: 'group/model' })
  assert.deepEqual(splitRoute('provider'), { provider: 'provider', model: '' })
  assert.deepEqual(splitRoute('/model'), { provider: '/model', model: '' })
  assert.deepEqual(splitRoute(undefined), { provider: '', model: '' })
})

test('fakeModules supplies the exact downstream shape and shallow module overrides', () => {
  const modules = fakeModules()
  assert.deepEqual(modules, {
    sliceModule: {
      enabled: true, status: 'ok',
      docs: { guide: 'C:/p/docs/module/lead-guide.md', actions: 'C:/p/docs/module/actions.md' }
    },
    review: { enabled: true, role: 'reviewer', status: 'ok', docs: { standard: 'C:/p/docs/review/review-standard.md' } },
    diagrams: { enabled: true, role: 'designer', status: 'ok', docs: { standard: 'C:/p/docs/diagrams/standard.md' } }
  })
  assert.deepEqual(fakeModules({ review: { enabled: false } }), { ...modules, review: { ...modules.review, enabled: false } })
  assert.deepEqual(fakeModules({ review: { docs: { custom: 'C:/custom' } } }).review.docs, { custom: 'C:/custom' })
})

test('existsFrom normalizes both stored and queried path separators', async () => {
  const backslash = String.fromCharCode(92)
  const exists = existsFrom(['C:/p/docs/standard.md', ['C:', 'p', 'docs', 'other.md'].join(backslash)])
  assert.equal(await exists(['C:', 'p', 'docs', 'standard.md'].join(backslash)), true)
  assert.equal(await exists('C:/p/docs/other.md'), true)
  assert.equal(await exists('C:/p/docs/missing.md'), false)
})
