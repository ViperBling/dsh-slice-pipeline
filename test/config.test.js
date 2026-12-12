import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  Config, ROLE_KEYS, DEFAULT_ROUTE, EXTERNAL_CLI_KEYS, DEFAULT_REVIEW_STANDARD_PATH,
  DEFAULT_CONVERGENCE_REMINDER_MINUTES, DEFAULT_AI_OUT_ROOT, REVIEW_TIER_KEYS, DEFAULT_REVIEW_TIERS,
  WORKFLOW_MODES, DEFAULT_WORKFLOW, DESIGNER_EFFORT_MODES, DEFAULT_DESIGNER_EFFORTS,
  FOCUS_RULE_PATTERN, DEFAULT_FOCUS_RULES, DEFAULT_BUDGET, DEFAULT_SNAPSHOT_WARN_MB,
  DEFAULT_P4_CODE_EXTENSIONS, DEFAULT_PLAIN_WORDS, LEGACY_REVIEW_STANDARD_ALIASES, INDEX_PATH,
  MODULE_KEYS, MODULE_DEFS, SKILL_MODULES,
  BUILTIN_STANDARDS, DEFAULT_CODE_PROFILES, CODE_PROFILE_MIGRATION_NOTICE, CODE_PROFILE_CONFLICT_NOTICE,
  codeProfilePlan, codeProfileWarnings, effectiveCodeProfiles,
  readValue, readConfig, splitRoute, getConfigPath, parseFocusRule, resolveAiOutRoot, isAbsolutePath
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
  // A module starts on `auto` unless `init` names a mode, and each designed mode ships its own depth.
  assert.equal(c.defaultWorkflow, DEFAULT_WORKFLOW)
  assert.deepEqual(c.designerEfforts, DEFAULT_DESIGNER_EFFORTS)
  assert.deepEqual(c.budget, DEFAULT_BUDGET)
  assert.equal(c.snapshotWarnMB, DEFAULT_SNAPSHOT_WARN_MB)
  assert.deepEqual(c.p4CodeExtensions, DEFAULT_P4_CODE_EXTENSIONS)
  assert.deepEqual(c.plainWords, DEFAULT_PLAIN_WORDS)
  assert.equal(DEFAULT_PLAIN_WORDS.length, 20)
})

test('workflow mode and designer efforts fall back only when the value is nullish', () => {
  const fallback = readConfig({ defaultWorkflow: null, designerEfforts: { A2: null, B: undefined, C: null } })
  assert.equal(fallback.defaultWorkflow, DEFAULT_WORKFLOW)
  assert.deepEqual(fallback.designerEfforts, DEFAULT_DESIGNER_EFFORTS)
  // Empty is a value: it means "no explicit reasoning effort" for that mode.
  const kept = readConfig({ defaultWorkflow: 'A1', designerEfforts: { A2: '', B: 'high', C: 'high' } })
  assert.equal(kept.defaultWorkflow, 'A1')
  assert.deepEqual(kept.designerEfforts, { A2: '', B: 'high', C: 'high' })
})

test('module-flow overrides are read back unchanged', () => {
  const c = readConfig(Config({
    aiOutRoot: 'D:/AIOut/modules',
    reviewTiers: { high: { route: 'p/m', effort: 'low' }, standard: { route: 'x/y' }, light: { effort: 'xhigh' } },
    defaultWorkflow: 'B',
    designerEfforts: { A2: 'low', B: '', C: 'max' },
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
  assert.equal(c.defaultWorkflow, 'B')
  // An empty designer effort is a real decision ("let the model decide"), not the shipped default.
  assert.deepEqual(c.designerEfforts, { A2: 'low', B: '', C: 'max' })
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
  // The mode vocabulary is fixed: no invented modes, no lower-case spelling of A1/A2/B/C.
  for (const mode of ['D', 'a1', 'a2', 'b', 'c', 'Auto', '', 'auto ']) {
    assert.throws(() => Config({ defaultWorkflow: mode }), /defaultWorkflow/, mode)
  }
  assert.throws(() => Config({ designerEfforts: { A2: 3 } }), /designerEfforts/)
  assert.throws(() => Config({ designerEfforts: { B: { level: 'high' } } }), /designerEfforts/)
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
  // A module may only start in one of the five confirmed modes; `auto` is the shipped default.
  assert.deepEqual(WORKFLOW_MODES, ['auto', 'A1', 'A2', 'B', 'C'])
  assert.equal(DEFAULT_WORKFLOW, 'auto')
  assert.deepEqual(DESIGNER_EFFORT_MODES, ['A2', 'B', 'C'])
  assert.deepEqual(DEFAULT_DESIGNER_EFFORTS, { A2: 'medium', B: 'high', C: 'xhigh' })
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

test('isAbsolutePath accepts the absolute spellings of both platforms and nothing else', () => {
  const backslash = String.fromCharCode(92)
  const absolute = [
    'D:/AIOut/modules',
    ['C:', 'AIOut', 'modules'].join(backslash),
    '/tmp/modules',
    '//server/share',
    [backslash, backslash, 'server', 'share'].join(backslash)
  ]
  for (const value of absolute) assert.equal(isAbsolutePath(value), true, value)
  const relative = ['', 'relative/modules', 'AIOut/modules', '~', '~/AIOut/modules', 'C:modules', '1:/bad']
  for (const value of relative) assert.equal(isAbsolutePath(value), false, value)
  for (const value of [undefined, null, 42, false, {}]) assert.equal(isAbsolutePath(value), false, String(value))
})

test('array settings are returned as copies, not the shared defaults', () => {
  const first = readConfig({})
  first.focusRules.push('**/*.lua => engine-runtime')
  first.p4CodeExtensions.push('.lua')
  first.plainWords.push('黑话')
  first.designerEfforts.B = 'low'
  const second = readConfig({})
  assert.deepEqual(second.focusRules, DEFAULT_FOCUS_RULES)
  assert.deepEqual(second.p4CodeExtensions, DEFAULT_P4_CODE_EXTENSIONS)
  assert.deepEqual(second.plainWords, DEFAULT_PLAIN_WORDS)
  assert.deepEqual(first.reviewTiers, DEFAULT_REVIEW_TIERS)
  assert.deepEqual(second.designerEfforts, DEFAULT_DESIGNER_EFFORTS)
  assert.deepEqual(first.designerEfforts, { A2: 'medium', B: 'low', C: 'xhigh' })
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
  raw.defaultWorkflow = 'C'
  raw.designerEfforts = { A2: 'low', B: '', C: 'max' }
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

test('codeProfiles ships one rule per language extension and hands back copies', () => {
  const defaults = readConfig(Config({}))
  assert.deepEqual(defaults.codeProfiles, DEFAULT_CODE_PROFILES)
  assert.equal(DEFAULT_CODE_PROFILES.length, 18)
  // The C/C++ extension set is the one `INCLUDE_FILE` of the include-order check uses.
  assert.deepEqual(
    DEFAULT_CODE_PROFILES.filter((rule) => rule.standard === 'cpp').map((rule) => rule.glob),
    ['**/*.c', '**/*.cc', '**/*.cpp', '**/*.cxx', '**/*.mm', '**/*.h', '**/*.hh', '**/*.hpp', '**/*.hxx', '**/*.inl']
  )
  // The three shipped language standards point at the docs the task books name.
  assert.deepEqual(Object.keys(BUILTIN_STANDARDS), ['cpp', 'csharp', 'shader'])
  for (const [key, standard] of Object.entries(BUILTIN_STANDARDS)) {
    assert.equal(standard.key, key)
    assert.equal(standard.path, `docs/coding/${key}.md`)
    assert.ok(standard.label !== '' && standard.summary !== '', key)
  }
  // Mutating what the config hands back may not touch the shipped defaults.
  const first = readConfig(Config({}))
  first.codeProfiles[0].focus = 'changed'
  first.codeProfiles.push({ glob: '**/*.lua', focus: 'plugin-dev', standard: '' })
  assert.equal(DEFAULT_CODE_PROFILES[0].focus, 'editor-tool')
  assert.equal(readConfig(Config({})).codeProfiles.length, 18)
  assert.deepEqual(readConfig({}).codeProfiles, DEFAULT_CODE_PROFILES)
})

test('codeProfiles schema takes rules and rejects a blank glob, a missing glob or an upper-case focus', () => {
  const c = readConfig(Config({
    codeProfiles: [
      { glob: 'Runtime/**', focus: 'engine-runtime' },
      { glob: '**/*.cs', standard: 'csharp' },
      { glob: 'ThirdParty/**', standard: 'none' }
    ]
  }))
  // Missing focus / standard are filled with the empty string, which means "decides nothing here".
  assert.deepEqual(c.codeProfiles, [
    { glob: 'Runtime/**', focus: 'engine-runtime', standard: '' },
    { glob: '**/*.cs', focus: '', standard: 'csharp' },
    { glob: 'ThirdParty/**', focus: '', standard: 'none' }
  ])
  assert.throws(() => Config({ codeProfiles: [{ glob: 'has space/**' }] }), /codeProfiles/)
  assert.throws(() => Config({ codeProfiles: [{ glob: '' }] }), /codeProfiles/)
  assert.throws(() => Config({ codeProfiles: [{ focus: 'engine-runtime' }] }), /codeProfiles/)
  assert.throws(() => Config({ codeProfiles: [{ glob: 'Runtime/**', focus: 'EngineRuntime' }] }), /codeProfiles/)
  // An explicit empty list is a decision too: the user turned every rule off.
  assert.deepEqual(readConfig(Config({ codeProfiles: [] })).codeProfiles, [])
})

test('effectiveCodeProfiles covers the four config combinations and explains each of them', () => {
  const legacy = ['**/*.shader => shader', 'Runtime/** => engine-runtime']
  const mine = [{ glob: '**/*.lua', focus: 'plugin-dev', standard: '' }]

  // 1. Nothing customised: the shipped rules, no reminder.
  const shipped = codeProfilePlan(readConfig(Config({})))
  assert.equal(shipped.source, 'default')
  assert.deepEqual(shipped.warnings, [])
  assert.deepEqual(shipped.profiles, DEFAULT_CODE_PROFILES)
  // Re-declaring the defaults verbatim is still "not customised".
  assert.equal(codeProfilePlan(readConfig(Config({ focusRules: [...DEFAULT_FOCUS_RULES] }))).source, 'default')

  // 2. Only codeProfiles customised: exactly those rules, no reminder.
  const own = codeProfilePlan(readConfig(Config({ codeProfiles: mine })))
  assert.equal(own.source, 'codeProfiles')
  assert.deepEqual(own.warnings, [])
  assert.deepEqual(own.profiles, mine)

  // 3. Only the old focusRules customised: each old rule keeps its focus, the language standards are
  // added without a focus of their own, and the Lead is told to migrate.
  const bridged = codeProfilePlan(readConfig(Config({ focusRules: legacy })))
  assert.equal(bridged.source, 'legacy-focusRules')
  assert.deepEqual(bridged.warnings, [CODE_PROFILE_MIGRATION_NOTICE])
  assert.deepEqual(bridged.profiles.slice(0, 2), [
    { glob: '**/*.shader', focus: 'shader', standard: 'shader' },
    { glob: 'Runtime/**', focus: 'engine-runtime', standard: '' }
  ])
  assert.deepEqual(
    bridged.profiles.filter((rule) => rule.focus === '').map((rule) => rule.standard).slice(0, 2),
    ['shader', 'shader']
  )
  assert.ok(bridged.profiles.some((rule) => rule.glob === '**/*.cs' && rule.standard === 'csharp'))

  // 4. Both customised: codeProfiles wins, with a reminder to delete the old setting.
  const both = codeProfilePlan(readConfig(Config({ codeProfiles: mine, focusRules: legacy })))
  assert.equal(both.source, 'both')
  assert.deepEqual(both.profiles, mine)
  assert.deepEqual(both.warnings, [CODE_PROFILE_CONFLICT_NOTICE])

  // The two public readers are the plan itself, and focusDir stays a separate setting.
  assert.deepEqual(effectiveCodeProfiles(readConfig(Config({ focusRules: legacy }))), bridged.profiles)
  assert.deepEqual(codeProfileWarnings(readConfig(Config({ focusRules: legacy }))), [CODE_PROFILE_MIGRATION_NOTICE])
  assert.deepEqual(codeProfileWarnings(readConfig(Config({}))), [])
  const custom = readConfig(Config({ focusDir: 'D:/focus', focusRules: legacy }))
  assert.equal(custom.focusDir, 'D:/focus')
  assert.equal(codeProfilePlan(custom).source, 'legacy-focusRules')
})
