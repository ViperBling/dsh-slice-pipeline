import test from 'node:test'
import assert from 'node:assert/strict'
import { MODULE_DEFS, MODULE_KEYS, REVIEW_TIER_KEYS, parseFocusRule } from '../lib/config.js'
import { cleanPathInput, isContentLike } from '../lib/paths.js'
import { LEGACY_CONTENT_HINT } from '../lib/tui.js'
import { loadClientHarness } from './helpers/client-harness.js'

const settle = () => new Promise((resolve) => setImmediate(resolve))

function findNode(node, prop, value) {
  if (!node || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, prop, value)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (node.props && node.props[prop] === value) return node
  return findNode(node.children, prop, value)
}

function collectByProp(node, prop, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectByProp(child, prop, out)
    return out
  }
  if (node.props && node.props[prop] !== undefined) out.push(node.props[prop])
  if (node.children) collectByProp(node.children, prop, out)
  return out
}

test('registers the Slice Pipeline tab', async () => {
  const { registration } = (await loadClientHarness()).mount({})
  assert.equal(registration.slot, 'settings.plugins.tab')
  assert.equal(registration.def.id, 'dsh-slice-pipeline')
})

test('renders one module card per module in order', async () => {
  const { tree } = (await loadClientHarness()).mount({})
  assert.deepEqual(collectByProp(tree, 'data-module'), MODULE_KEYS)
})

test('toggle and role changes write path-level ops', async () => {
  const m = (await loadClientHarness()).mount({})
  m.byField('modules.diagrams.enabled').props.onChange({ target: { checked: false } })
  m.byField('modules.review.role').props.onChange({ target: { value: 'task' } })
  await settle()
  assert.deepEqual(m.mutations, [
    [{ op: 'set', path: ['modules', 'diagrams', 'enabled'], value: false }],
    [{ op: 'set', path: ['modules', 'review', 'role'], value: 'task' }]
  ])
})

test('path blur: newline rejected, blank unsets, unchanged is silent, quotes stripped', async () => {
  const m = (await loadClientHarness()).mount({ reviewStandard: 'docs/x.md' })
  const f = m.byField('reviewStandard')
  f.props.onBlur({ target: { value: 'a\nb' } })
  f.props.onBlur({ target: { value: 'docs/x.md' } })
  f.props.onBlur({ target: { value: '' } })
  f.props.onBlur({ target: { value: '"C:' + String.fromCharCode(92) + 'r.md"' } })
  await settle()
  assert.ok(m.stateWrites.some((v) => typeof v === 'string' && v.includes('换行')))
  assert.deepEqual(m.mutations, [
    [{ op: 'unset', path: ['reviewStandard'] }],
    [{ op: 'set', path: ['reviewStandard'], value: 'C:' + String.fromCharCode(92) + 'r.md' }]
  ])
})

test('content-like path input is rejected without mutation', async () => {
  const m = (await loadClientHarness()).mount({})
  m.byField('reviewStandard').props.onBlur({ target: { value: '# 标题 内容' } })
  await settle()
  assert.deepEqual(m.mutations, [])
  assert.ok(m.stateWrites.some((v) => typeof v === 'string' && v.includes('换行')))
})

test('blank blur clears a legacy content-like stored value', async () => {
  const m = (await loadClientHarness()).mount({ reviewStandard: '# 审查规范\n正文' })
  m.byField('reviewStandard').props.onBlur({ target: { value: '' } })
  await settle()
  assert.deepEqual(m.mutations, [[{ op: 'unset', path: ['reviewStandard'] }]])
})

test('doc path inputs render the path hint', async () => {
  const m = (await loadClientHarness()).mount({})
  assert.ok(m.text().includes('相对插件根目录，或填写绝对路径；内容请直接编辑文件'))
})

test('legacy content is never rendered; alias shows the mapping note', async () => {
  const h = await loadClientHarness()
  const legacy = h.mount({ reviewStandard: '# 审查规范\n秘密正文' })
  assert.equal(legacy.text().includes('秘密正文'), false)
  assert.equal(legacy.byField('reviewStandard').props.defaultValue, '')
  assert.ok(legacy.text().includes('检测到旧版内容型配置'))
  assert.ok(h.mount({ reviewStandard: 'review-standard.md' }).text().includes('已自动映射到 docs/review/review-standard.md'))
})

test('convergence reminder input writes 0-60 minutes and rejects larger values', async () => {
  const m = (await loadClientHarness()).mount({})
  const field = m.byField('convergenceReminderMinutes')
  assert.ok(field, 'convergence reminder input renders')
  assert.equal(field.props.max, 60)
  field.props.onBlur({ target: { value: '45' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['convergenceReminderMinutes'], value: 45 }])
  field.props.onBlur({ target: { value: '61' } })
  await settle()
  assert.equal(m.mutations.length, 1, 'values above 60 minutes are rejected')
  field.props.onBlur({ target: { value: '0' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['convergenceReminderMinutes'], value: 0 }])
})

test('external agent timeout inputs write minutes and reject invalid values', async () => {
  const m = (await loadClientHarness()).mount({})
  assert.ok(m.byField('externalAgents.timeoutMinutes'), 'overall timeout input renders')
  m.byField('externalAgents.timeoutMinutes').props.onBlur({ target: { value: '90' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['externalAgents', 'timeoutMinutes'], value: 90 }])
  m.byField('externalAgents.timeoutMinutes').props.onBlur({ target: { value: '0' } })
  await settle()
  assert.equal(m.mutations.length, 1, 'invalid minute count is rejected')
  m.byField('externalAgents.firstResponseTimeoutMinutes').props.onBlur({ target: { value: '15' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['externalAgents', 'firstResponseTimeoutMinutes'], value: 15 }])
})

test('module-flow number inputs validate before writing', async () => {
  const m = (await loadClientHarness()).mount({ budget: { fixRounds: 2, dispatches: 10 }, snapshotWarnMB: 500 })
  m.byField('budget.fixRounds').props.onBlur({ target: { value: '4' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['budget', 'fixRounds'], value: 4 }])
  m.byField('budget.fixRounds').props.onBlur({ target: { value: '11' } })
  await settle()
  assert.equal(m.mutations.length, 1, 'out-of-range fix rounds are rejected')
  assert.ok(m.stateWrites.some((value) => typeof value === 'string' && value.includes('0–10')))
  m.byField('budget.dispatches').props.onBlur({ target: { value: '0' } })
  await settle()
  assert.equal(m.mutations.length, 1, 'dispatches below one are rejected')
  m.byField('budget.dispatches').props.onBlur({ target: { value: '25' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['budget', 'dispatches'], value: 25 }])
  m.byField('snapshotWarnMB').props.onBlur({ target: { value: '-1' } })
  await settle()
  assert.equal(m.mutations.length, 2, 'negative thresholds are rejected')
  m.byField('snapshotWarnMB').props.onBlur({ target: { value: '0' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['snapshotWarnMB'], value: 0 }])
  const beforeBlank = m.mutations.length
  for (const blank of ['', '   ']) {
    for (const field of ['budget.fixRounds', 'budget.dispatches', 'snapshotWarnMB']) {
      m.byField(field).props.onBlur({ target: { value: blank } })
      await settle()
    }
  }
  assert.equal(m.mutations.length, beforeBlank, 'blank numeric input must not write a value')
  assert.ok(m.stateWrites.some((value) => typeof value === 'string' && value.includes('不能为空')))
})

test('module-flow path inputs clean quotes, skip unchanged and unset when blank', async () => {
  const m = (await loadClientHarness()).mount({ aiOutRoot: '~/AIOut/modules', focusDir: 'D:/focus' })
  m.byField('aiOutRoot').props.onBlur({ target: { value: '~/AIOut/modules' } })
  m.byField('aiOutRoot').props.onBlur({ target: { value: ' "D:/AIOut/other" ' } })
  await settle()
  assert.deepEqual(m.mutations, [[{ op: 'set', path: ['aiOutRoot'], value: 'D:/AIOut/other' }]])
  m.byField('aiOutRoot').props.onBlur({ target: { value: '' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'unset', path: ['aiOutRoot'] }])
  m.byField('focusDir').props.onBlur({ target: { value: '' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'unset', path: ['focusDir'] }])
})

// Catches a settings page that still sends new users to aiOutRoot instead of the project directory.
test('aiOutRoot field explains that modules live in their project by default', async () => {
  const m = (await loadClientHarness()).mount({})
  const label = findNode(m.tree, 'key', 'aiOutRoot')
  assert.equal(label.children[0], '备用模块根目录（可选，默认放项目内 <仓库>/AIOut/<模块名>，可用 ~/ 开头）')
  assert.equal(m.byField('aiOutRoot').props.placeholder, '留空即可；非仓库或跨仓模块可填 ~/Documents/AIOut/modules')
  assert.ok(m.text().includes('模块默认放在自己项目里的 <仓库顶层>/AIOut/<模块名>'))
  assert.equal(m.text().includes('模块根目录（可用 ~/ 开头）'), false)
})

test('review tier selects write routes and efforts', async () => {
  const m = (await loadClientHarness()).mount({ reviewTiers: { high: { route: 'p/m', effort: 'max' } } })
  assert.equal(m.byField('reviewTiers.high.route').props.value, 'p/m')
  m.byField('reviewTiers.high.route').props.onChange({ target: { value: 'x/y' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['reviewTiers', 'high', 'route'], value: 'x/y' }])
  m.byField('reviewTiers.high.effort').props.onChange({ target: { value: 'low' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['reviewTiers', 'high', 'effort'], value: 'low' }])
  for (const key of REVIEW_TIER_KEYS) {
    assert.ok(m.byField('reviewTiers.' + key + '.route'), key + ' route select renders')
    assert.ok(m.byField('reviewTiers.' + key + '.effort'), key + ' effort select renders')
  }
})

test('focus rules text rejects a malformed line and writes valid lines', async () => {
  const m = (await loadClientHarness()).mount({ focusRules: ['**/*.shader => shader'] })
  m.byField('focusRules').props.onBlur({ target: { value: '**/*.shader => shader\nbad line' } })
  await settle()
  assert.deepEqual(m.mutations, [])
  assert.ok(m.stateWrites.some((value) => typeof value === 'string' && value.includes('第 2 行')))
  m.byField('focusRules').props.onBlur({ target: { value: '**/*.shader => shader\nEditor/** => editor-tool' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [
    { op: 'set', path: ['focusRules'], value: ['**/*.shader => shader', 'Editor/** => editor-tool'] }
  ])
  m.byField('focusRules').props.onBlur({ target: { value: '' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'unset', path: ['focusRules'] }])
})

test('extensions and plain words inputs write cleaned lists', async () => {
  const m = (await loadClientHarness()).mount({ p4CodeExtensions: ['.cs'], plainWords: ['落盘'] })
  m.byField('p4CodeExtensions').props.onBlur({ target: { value: 'cs shader' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['p4CodeExtensions'], value: ['.cs', '.shader'] }])
  m.byField('p4CodeExtensions').props.onBlur({ target: { value: 'cs bad/x' } })
  await settle()
  assert.equal(m.mutations.length, 1, 'invalid extensions are rejected')
  m.byField('plainWords').props.onBlur({ target: { value: '落盘\n兜底' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['plainWords'], value: ['落盘', '兜底'] }])
  m.byField('plainWords').props.onBlur({ target: { value: '' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'unset', path: ['plainWords'] }])
})

test('client definitions match the host', async () => {
  const {
    MODULES, cleanPathInput: c, isContentLike: i,
    splitLines, parseFocusRulesText, parseExtensionsText, REVIEW_TIER_KEYS: tierKeys
  } = (await loadClientHarness()).exports.helpers
  assert.deepEqual(MODULES.map((m) => m.key), MODULE_KEYS)
  assert.deepEqual(MODULES.map((m) => m.title), MODULE_KEYS.map((key) => MODULE_DEFS[key].title))
  assert.deepEqual(MODULES.map((m) => m.role), MODULE_KEYS.map((key) => MODULE_DEFS[key].role))
  for (const [index, key] of MODULE_KEYS.entries()) {
    const expectedDocs = Object.entries(MODULE_DEFS[key].docs)
      .filter(([, doc]) => doc.configPath !== null)
      .map(([docKey, doc]) => ({
        docKey,
        label: doc.label,
        defaultPath: doc.defaultPath,
        configPath: doc.configPath
      }))
    assert.deepEqual(MODULES[index].docs, expectedDocs)
  }
  for (const s of ['  "a b"  ', "'x'", '', 'docs' + String.fromCharCode(92) + 'y.md']) assert.equal(c(s), cleanPathInput(s))
  for (const s of ['# h', 'a\nb', 'x'.repeat(401), 'ok.md']) assert.equal(i(s), isContentLike(s))
  assert.deepEqual(tierKeys, REVIEW_TIER_KEYS)
  assert.deepEqual(splitLines(' a \r\n b \n\n'), ['a', 'b'])
  for (const sample of ['**/*.shader => shader', 'Editor/** => editor-tool', 'bad', '', 'a => B']) {
    assert.equal(parseFocusRulesText(sample).ok, splitLines(sample).every((line) => parseFocusRule(line) !== null), sample)
  }
  assert.deepEqual(parseExtensionsText('cs, .shader'), { ok: true, value: ['.cs', '.shader'] })
  assert.equal(parseExtensionsText('cs bad/x').ok, false)
})

test('alias mapping note is scoped to the review doc', async () => {
  const { MODULES, describeStoredPath } = (await loadClientHarness()).exports.helpers
  const diagramsDoc = MODULES.find((m) => m.key === 'diagrams').docs[0]
  assert.equal(describeStoredPath(diagramsDoc, 'review-standard.md').note, null)
})

test('legacy content note matches the TUI hint exactly', async () => {
  const { describeStoredPath } = (await loadClientHarness()).exports.helpers
  assert.equal(describeStoredPath({}, '# h').note, LEGACY_CONTENT_HINT)
})

const DISCOVERY_CANARY = 'canary-token-9f3a'
const FAMILIES = [
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    defaultModelId: '',
    tiers: [
      { id: 'low', label: 'Low', value: 'gemini-4-neon-low' },
      { id: 'high', label: 'High', value: 'gemini-4-neon-high' }
    ]
  },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', defaultModelId: '', tiers: [{ id: 'low', label: 'Low', value: 'gemini-4-carbon-low' }] },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', defaultModelId: 'gemini-pro-orchestrator', tiers: [] },
  { id: 'alpha', label: 'Alpha', defaultModelId: 'alpha', tiers: [{ id: 'low', label: 'Low', value: 'alpha-low' }] }
]
const DISCOVERY = {
  claude: {
    installed: true,
    options: [{ value: '', label: 'Claude CLI 默认' }, { value: 'sonnet', label: 'sonnet → claude-sonnet-5-5' }],
    current: { model: 'sonnet', envModel: '', aliases: { sonnet: '', opus: '', haiku: '' } },
    problems: [],
    token: DISCOVERY_CANARY
  },
  antigravity: {
    installed: false,
    options: [
      { value: '', label: 'AntiGravity 默认模型' },
      { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', oauth: DISCOVERY_CANARY }
    ],
    current: { model: '', secret: DISCOVERY_CANARY },
    problems: ['config-missing'],
    families: FAMILIES,
    env: { AGY_TOKEN: DISCOVERY_CANARY }
  }
}

test('each role writes only its own CLI, and a CLI change never touches the model', async () => {
  const m = (await loadClientHarness()).mount({
    externalAgents: {
      designer: { enabled: true, cli: 'claude', model: 'sonnet' },
      reviewer: { enabled: false, cli: 'antigravity', model: 'gemini-4-neon-high' }
    }
  })
  assert.equal(m.byField('externalAgents.designer.cli').props.value, 'claude')
  assert.equal(m.byField('externalAgents.reviewer.cli').props.value, 'antigravity')
  m.byField('externalAgents.designer.cli').props.onChange({ target: { value: 'antigravity' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['externalAgents', 'designer', 'cli'], value: 'antigravity' }])
  m.byField('externalAgents.reviewer.cli').props.onChange({ target: { value: 'claude' } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['externalAgents', 'reviewer', 'cli'], value: 'claude' }])
  m.byField('externalAgents.reviewer.enabled').props.onChange({ target: { checked: true } })
  await settle()
  assert.deepEqual(m.mutations.at(-1), [{ op: 'set', path: ['externalAgents', 'reviewer', 'enabled'], value: true }])
  // Only CLI/enabled fields were written: the model strings were never cleared.
  for (const ops of m.mutations) {
    for (const op of ops) assert.equal(op.path.includes('model'), false, JSON.stringify(op))
  }
})

test('both CLIs always stay selectable, and an uninstalled one is only marked', async () => {
  const { externalCliChoices, describeExternalChannel } = (await loadClientHarness()).exports.helpers
  assert.deepEqual(externalCliChoices(DISCOVERY), [
    { value: 'claude', label: 'Claude Code（已安装）' },
    { value: 'antigravity', label: 'AntiGravity（未安装）' }
  ])
  assert.match(describeExternalChannel(DISCOVERY, 'antigravity'), /未安装；未找到 CLI 配置文件/)
  assert.match(describeExternalChannel(DISCOVERY, 'claude'), /已安装/)
  assert.match(describeExternalChannel(null, 'claude'), /发现结果不可用/)
})

test('a saved model survives an empty or unknown model list', async () => {
  const { buildClaudeModelChoices, buildAntiGravityModelState } = (await loadClientHarness()).exports.helpers
  assert.deepEqual(buildClaudeModelChoices(DISCOVERY, 'gone-model').at(-1), {
    value: 'gone-model', label: 'gone-model（当前保存值，未检测到）'
  })
  const detected = buildAntiGravityModelState(DISCOVERY, 'gemini-4-neon-high')
  assert.equal(detected.detected, true)
  assert.equal(detected.familyId, 'gemini-4-neon')
  assert.equal(detected.tierId, 'high')
  const unknown = buildAntiGravityModelState(DISCOVERY, 'gemini-4-gone-high')
  assert.equal(unknown.detected, false)
  assert.equal(unknown.familyId, '__saved__')
  assert.match(unknown.notice, /gemini-4-gone-high/)
  assert.equal(unknown.familyChoices.at(-1).label, 'gemini-4-gone-high（当前保存值，未检测到）')
  const empty = buildAntiGravityModelState({ antigravity: { installed: true, options: [], families: [], problems: [] } }, 'x-high')
  assert.equal(empty.available, false)
  assert.equal(empty.detected, false)
})

test('the settings mapping matches the host mapping for the same family and depth', async () => {
  const { selectAntiGravityModelValue, antiGravityTierChoices, buildAntiGravityModelState } = (await loadClientHarness()).exports.helpers
  const { mapAntiGravityModelSelection } = await import('../lib/antigravity-model-map.js')
  const state = buildAntiGravityModelState(DISCOVERY, '')
  for (const family of FAMILIES) {
    const tiers = antiGravityTierChoices(state, family.id)
    for (const tier of ['', ...tiers.choices.map((choice) => choice.value)]) {
      const client = selectAntiGravityModelValue(FAMILIES, family.id, tier)
      const host = mapAntiGravityModelSelection(FAMILIES, { familyId: family.id, tier })
      assert.equal(client.ok, host.ok, family.id + '/' + tier)
      if (host.ok === true) assert.equal(client.value, host.value, family.id + '/' + tier)
      else assert.equal(client.message, host.message, family.id + '/' + tier)
    }
  }
  assert.deepEqual(selectAntiGravityModelValue(FAMILIES, 'gemini-4-neon', 'high'), { ok: true, value: 'gemini-4-neon-high' })
  assert.equal(selectAntiGravityModelValue(FAMILIES, 'gemini-4-carbon', 'xhigh').ok, false)
  assert.deepEqual(selectAntiGravityModelValue(FAMILIES, 'gemini-pro-orchestrator', ''), { ok: true, value: 'gemini-pro-orchestrator' })
  assert.equal(selectAntiGravityModelValue(FAMILIES, '', '').value, '')
})

test('credentials or extra fields in the discovery payload never reach the interface text', async () => {
  const helpers = (await loadClientHarness()).exports.helpers
  const rendered = JSON.stringify([
    helpers.externalCliChoices(DISCOVERY),
    helpers.describeExternalChannel(DISCOVERY, 'claude'),
    helpers.describeExternalChannel(DISCOVERY, 'antigravity'),
    helpers.buildClaudeModelChoices(DISCOVERY, 'sonnet'),
    helpers.buildAntiGravityModelState(DISCOVERY, 'gemini-4-neon-high').familyChoices,
    helpers.buildAntiGravityModelState(DISCOVERY, 'gone-high').familyChoices
  ])
  assert.equal(rendered.includes(DISCOVERY_CANARY), false)
  assert.equal(rendered.includes('oauth'), false)
  assert.equal(rendered.includes('AGY_TOKEN'), false)
})

test('switching model family keeps the depth the target really has and never replaces it silently', async () => {
  const { nextAntiGravitySelection } = (await loadClientHarness()).exports.helpers
  // The target family has the same depth: the selection follows it.
  assert.deepEqual(nextAntiGravitySelection(FAMILIES, 'high', 'gemini-4-neon'), {
    write: 'gemini-4-neon-high', tier: 'high', message: ''
  })
  // The target family does not have that depth: nothing is written.
  const missing = nextAntiGravitySelection(FAMILIES, 'high', 'gemini-4-carbon')
  assert.equal(missing.write, null)
  assert.equal(missing.tier, null, 'the depth has to be chosen again')
  assert.match(missing.message, /没有“high”档位/)
  // A family without depth is only itself, so its own model id is written.
  assert.deepEqual(nextAntiGravitySelection(FAMILIES, 'high', 'gemini-pro-orchestrator'), {
    write: 'gemini-pro-orchestrator', tier: '', message: ''
  })
  // The "saved value, not detected" placeholder never writes anything.
  assert.deepEqual(nextAntiGravitySelection(FAMILIES, 'high', '__saved__'), { write: null, tier: null, message: '' })
})

test('an explicitly chosen "no depth" follows the target family when it has a base model', async () => {
  const { nextAntiGravitySelection } = (await loadClientHarness()).exports.helpers
  // The user picked "no depth" and the target family really lists that model.
  assert.deepEqual(nextAntiGravitySelection(FAMILIES, '', 'alpha'), { write: 'alpha', tier: '', message: '' })
  // The target family has no such model: nothing is written and a depth is asked for.
  const asked = nextAntiGravitySelection(FAMILIES, '', 'gemini-4-carbon')
  assert.equal(asked.write, null)
  assert.equal(asked.tier, null)
  assert.match(asked.message, /没有不带档位的模型/)
  // A family switch where no depth is chosen yet never writes anything.
  const pending = nextAntiGravitySelection(FAMILIES, null, 'gemini-4-neon')
  assert.equal(pending.write, null)
  assert.equal(pending.tier, null)
  assert.match(pending.message, /请先为该模型族选择推理档位/)
})

test('a committed model edit stops the draft from replaying later', async () => {
  const { consumeModelDraft, pendingModelWrite } = (await loadClientHarness()).exports.helpers
  const drafts = { designer: 'draft-a', reviewer: 'keep-me' }
  const afterCommit = consumeModelDraft(drafts, 'designer')
  assert.deepEqual(afterCommit, { reviewer: 'keep-me' })
  // After the commit the field follows the new saved value instead of the draft.
  assert.equal(pendingModelWrite('updated-b', afterCommit.designer), null)
  assert.deepEqual(consumeModelDraft({}, 'designer'), {})
  const untouched = { designer: 'other' }
  assert.equal(consumeModelDraft(untouched, 'reviewer'), untouched)
})

test('a hand-edited model field saves only a real change', async () => {
  const { pendingModelWrite } = (await loadClientHarness()).exports.helpers
  assert.equal(pendingModelWrite(' neon-high ', undefined), null, 'an untouched field never writes')
  assert.equal(pendingModelWrite(' neon-high ', ' neon-high '), null, 'no edit means no write')
  assert.equal(pendingModelWrite('neon-high', ' neon-high '), null, 'the same value is not rewritten')
  assert.equal(pendingModelWrite('neon-high', ' gemini-4-neon-high '), 'gemini-4-neon-high')
  assert.equal(pendingModelWrite('', 'gemini-4-neon-high'), 'gemini-4-neon-high')
})

test('an untouched empty-list model input does not rewrite the saved value', async () => {
  const m = (await loadClientHarness()).mount({
    externalAgents: { designer: { enabled: true, cli: 'antigravity', model: ' neon-high ' } }
  })
  const field = m.byField('externalAgents.designer.model')
  assert.ok(field, 'the hand-edit control renders while no list is available')
  assert.equal(typeof field.props.onChange, 'function', 'the control is editable')
  field.props.onBlur({ target: { value: ' neon-high ' } })
  await settle()
  assert.deepEqual(m.mutations, [], 'blurring without a change writes nothing')
})

test('progress and history name the executor instead of relying on the user label', async () => {
  const { cliBadge, normalizeCli, UNKNOWN_CLI_LABEL } = (await loadClientHarness()).exports.helpers
  assert.equal(cliBadge('antigravity'), 'AntiGravity')
  assert.equal(cliBadge('claude'), 'Claude')
  // A record with no CLI is unknown, not Claude: guessing hid the real executor.
  assert.equal(cliBadge(undefined), UNKNOWN_CLI_LABEL)
  assert.equal(cliBadge('something-else'), UNKNOWN_CLI_LABEL)
  assert.equal(UNKNOWN_CLI_LABEL, '外部 Agent')
  assert.equal(normalizeCli('antigravity'), 'antigravity')
  assert.equal(normalizeCli('claude'), 'claude')
  for (const value of ['', undefined, null, 'AntiGravity', 'claude-code', 42]) assert.equal(normalizeCli(value), '', String(value))
})

test('the CLI is taken from the run itself, never from the user-supplied label', async () => {
  const { extractCliFromEvents, resolveJobCli } = (await loadClientHarness()).exports.helpers
  const agyStream = [
    JSON.stringify({ v: 1, t: 'phase', phase: 'starting', label: '启动 AntiGravity', cli: 'antigravity', model: 'gemini-4-neon' }),
    JSON.stringify({ v: 1, t: 'text', text: 'hi' })
  ].join('\n')
  const claudeStream = JSON.stringify({ v: 1, t: 'phase', phase: 'starting', label: '启动 Claude', cli: 'claude' })
  assert.equal(extractCliFromEvents(agyStream), 'antigravity')
  assert.equal(extractCliFromEvents(claudeStream), 'claude')
  // A label the user can edit is not evidence.
  assert.equal(extractCliFromEvents(JSON.stringify({ v: 1, t: 'phase', label: 'AntiGravity 设计' })), '')
  assert.equal(extractCliFromEvents('not json'), '')
  assert.equal(extractCliFromEvents(undefined), '')
  // The old archives only carry the fixed start label, which still identifies them.
  assert.equal(extractCliFromEvents(JSON.stringify({ v: 1, t: 'phase', label: '启动 AntiGravity' })), 'antigravity')
  // Sources are consulted in a fixed order: row, timeline, stream, archive.
  assert.equal(resolveJobCli({ row: { cli: 'claude' }, timelineCli: 'antigravity' }), 'claude')
  assert.equal(resolveJobCli({ timelineCli: 'antigravity', observedText: claudeStream }), 'antigravity')
  assert.equal(resolveJobCli({ observedText: agyStream, archiveEntry: { cli: 'claude' } }), 'antigravity')
  assert.equal(resolveJobCli({ archiveEntry: { cli: 'claude' } }), 'claude')
  assert.equal(resolveJobCli({}), '', 'nothing known stays unknown')
})

test('the progress tab shows the CLI the run really used in the title and meta line', async () => {
  const harness = await loadClientHarness()
  const stream = [
    JSON.stringify({ v: 1, t: 'phase', phase: 'starting', label: '启动 AntiGravity', cli: 'antigravity', model: 'gemini-4-neon', thoughtLevel: 'xhigh' }),
    JSON.stringify({ v: 1, t: 'text', text: 'working' })
  ].join('\n') + '\n'
  // The live rows reach the panel without the plugin's custom `cli` field.
  const mounted = harness.mountProgressTab({
    sessionId: 's1',
    rows: [{ id: 'job-1', kind: 'claude', label: 'AntiGravity designer', status: 'running', startedAt: Date.now(), output: { total: stream.length } }],
    observed: { 'job-1': { text: stream } }
  })
  const text = mounted.text()
  assert.ok(text.includes('AntiGravity · AntiGravity designer'), text)
  assert.ok(text.includes('gemini-4-neon · xhigh'), 'the confirmed depth is shown next to the model')
  assert.equal(text.includes('Claude'), false, 'a run recorded as AntiGravity never reads as Claude')
})

test('the progress tab shows the unknown CLI instead of guessing Claude', async () => {
  const harness = await loadClientHarness()
  const mounted = harness.mountProgressTab({
    sessionId: 's1',
    rows: [{ id: 'job-2', kind: 'claude', label: 'designer', status: 'running', startedAt: Date.now(), output: { total: 10 } }],
    observed: {}
  })
  const text = mounted.text()
  assert.ok(text.includes('外部 Agent · designer'), text)
  assert.equal(text.includes('Claude'), false)
})

test('a Claude run without a thought level keeps its meta line unchanged', async () => {
  const harness = await loadClientHarness()
  const stream = [
    JSON.stringify({ v: 1, t: 'phase', phase: 'starting', label: '启动 Claude', cli: 'claude', model: 'sonnet' })
  ].join('\n') + '\n'
  const mounted = harness.mountProgressTab({
    sessionId: 's1',
    rows: [{ id: 'job-3', kind: 'claude', label: 'reviewer', cli: 'claude', status: 'running', startedAt: Date.now(), output: { total: stream.length } }],
    observed: { 'job-3': { text: stream } }
  })
  const text = mounted.text()
  assert.ok(text.includes('Claude · reviewer'), text)
  assert.ok(text.includes('sonnet · Claude'), text)
  assert.equal(text.includes(' ·  · '), false, 'an absent depth never leaves an empty separator')
})

test('the progress tab keeps a refusal reason on the failed tool row', async () => {
  const harness = await loadClientHarness()
  const stream = [
    JSON.stringify({ v: 1, t: 'phase', phase: 'starting', label: '启动 AntiGravity', cli: 'antigravity', model: 'gemini-4-neon' }),
    JSON.stringify({
      v: 1, t: 'tool', id: 'shell-1', name: 'Run git log', target: 'git log --output=x', status: 'end',
      ok: false, detail: 'execute:disallowed-option', denialCategory: 'command', denialMessage: '只读命令拒绝（execute:disallowed-option）'
    }),
    JSON.stringify({ v: 1, t: 'done', status: 'failed', detail: 'refused' })
  ].join('\n') + '\n'
  const mounted = harness.mountProgressTab({
    sessionId: 's1',
    rows: [{ id: 'job-4', kind: 'claude', label: 'designer', status: 'failed', startedAt: Date.now(), output: { total: stream.length } }],
    observed: { 'job-4': { text: stream } }
  })
  const text = mounted.text()
  assert.ok(text.includes('只读命令拒绝（execute:disallowed-option）'), text)
  assert.ok(text.includes('git log --output=x'), 'the target survives an end event without one')
})

const EFFORT_FAMILIES = [
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', defaultModelId: '', tiers: [
    { id: 'low', label: 'Low', value: 'gemini-4-neon-low' },
    { id: 'high', label: 'High', value: 'gemini-4-neon-high' }
  ] },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator', defaultModelId: 'gemini-pro-orchestrator', tiers: [] }
]
const EFFORT_DISCOVERY = {
  ...DISCOVERY,
  antigravity: { ...DISCOVERY.antigravity, families: EFFORT_FAMILIES }
}

test('the settings page says which AntiGravity depth will really run', async () => {
  const { describeAntiGravityEffort } = (await loadClientHarness()).exports.helpers
  // A depth the ACP surface does not publish is an error, not a quiet downgrade.
  const maxEffort = describeAntiGravityEffort('gemini-4-neon', 'max')
  assert.equal(maxEffort.supported, false)
  assert.equal(maxEffort.effective, 'max')
  assert.match(maxEffort.note, /不会降档|直接拒绝/)
  const unknown = describeAntiGravityEffort('gemini-4-neon', 'turbo')
  assert.equal(unknown.supported, false)
  // An explicit effort wins and the suffix it replaced is named.
  const override = describeAntiGravityEffort('gemini-4-neon-low', 'xhigh')
  assert.equal(override.supported, true)
  assert.equal(override.effective, 'xhigh')
  assert.equal(override.source, 'effort')
  assert.equal(override.overriddenSuffix, 'low')
  assert.match(override.note, /覆盖模型后缀“low”/)
  // A suffix alone decides the depth.
  const suffix = describeAntiGravityEffort('gemini-4-neon-high', '')
  assert.equal(suffix.source, 'model-suffix')
  assert.equal(suffix.effective, 'high')
  assert.match(suffix.note, /来自模型后缀/)
  // An unsupported suffix is reported as such.
  assert.equal(describeAntiGravityEffort('gemini-4-neon-max', '').supported, false)
  // Nothing configured keeps whatever the session already runs with.
  const nativeDefault = describeAntiGravityEffort('gemini-pro-orchestrator', '')
  assert.equal(nativeDefault.source, 'native')
  assert.match(nativeDefault.note, /ACP 原生当前档位/)
})

test('the live setup of a base model with a global depth is described as that depth', async () => {
  const { describeAntiGravityEffort } = (await loadClientHarness()).exports.helpers
  const live = describeAntiGravityEffort('gemini-4-neon', 'xhigh')
  assert.equal(live.supported, true)
  assert.equal(live.effective, 'xhigh')
  assert.equal(live.source, 'effort')
  assert.equal(live.overriddenSuffix, '')
  assert.match(live.note, /实际推理档位：xhigh（来自全局 effortLevel）/)
  const harness = await loadClientHarness()
  const mounted = harness.mount({
    externalAgents: {
      effortLevel: 'xhigh',
      designer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon' },
      reviewer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon' }
    }
  })
  const effortNodes = collectByProp(mounted.tree, 'data-effort-source')
  assert.deepEqual(effortNodes, ['effort', 'effort'], 'both AntiGravity cards show the depth source')
  assert.equal(mounted.byField('externalAgents.effortLevel').props.value, 'xhigh')
})

test('the browser suffix split matches the host mapping exactly', async () => {
  const { antiGravityModelSuffix, ANTI_GRAVITY_THOUGHT_LEVELS } = (await loadClientHarness()).exports.helpers
  const { splitTierSuffix } = await import('../lib/antigravity-model-map.js')
  const samples = [
    '', 'gemini-4-neon', 'gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high',
    'gemini-4-neon-xhigh', 'gemini-4-neon-max', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon',
    'gemini-4-neon-ultra', 'x-low', 'low', '-high'
  ]
  for (const sample of samples) {
    const host = splitTierSuffix(sample)
    const browser = antiGravityModelSuffix(sample)
    assert.equal(browser.base, host === null ? sample : host.base, sample)
    assert.equal(browser.tier, host === null ? '' : host.tier, sample)
  }
  assert.deepEqual(ANTI_GRAVITY_THOUGHT_LEVELS, ['low', 'medium', 'high', 'xhigh'])
})

test('the global effort control is labelled for both CLIs and keeps an unknown saved value', async () => {
  const harness = await loadClientHarness()
  const mounted = harness.mount({ externalAgents: { effortLevel: 'turbo' } })
  const field = mounted.byField('externalAgents.effortLevel')
  assert.ok(field, 'the effort control renders')
  assert.equal(field.props.value, 'turbo', 'an unknown saved value is not silently cleared')
  const options = field.children.map((option) => option.props.value)
  assert.deepEqual(options, ['', 'low', 'medium', 'high', 'xhigh', 'max', 'turbo'])
  assert.ok(mounted.text().includes('外部 CLI 推理档位（effortLevel；Claude 与 AntiGravity 通用）'))
  field.props.onChange({ target: { value: 'xhigh' } })
  await settle()
  assert.deepEqual(mounted.mutations.at(-1), [{ op: 'set', path: ['externalAgents', 'effortLevel'], value: 'xhigh' }])
})

test('an AntiGravity card shows the effective depth and an error for an unsupported one', async () => {
  const harness = await loadClientHarness()
  const shown = harness.mount({
    externalAgents: {
      effortLevel: 'xhigh',
      designer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon-low' }
    }
  })
  const text = shown.text()
  assert.ok(text.includes('实际推理档位：xhigh（来自全局 effortLevel，已覆盖模型后缀“low”）'), text)
  assert.ok(text.includes('拆分'), 'the card explains the split at run time')

  const unsupported = harness.mount({
    externalAgents: {
      effortLevel: 'max',
      designer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon' }
    }
  })
  assert.deepEqual(collectByProp(unsupported.tree, 'data-effort-source'), ['effort'])
  const errorNode = findNode(unsupported.tree, 'data-effort-source', 'effort')
  assert.equal(errorNode.props.style.color, 'var(--dsw-alias-state-error-primary)')
  assert.match(unsupported.text(), /不会降档|直接拒绝/)
})
