import test from 'node:test'
import assert from 'node:assert/strict'
import { MODULE_DEFS, MODULE_KEYS, REVIEW_TIER_KEYS, parseFocusRule } from '../lib/config.js'
import { cleanPathInput, isContentLike } from '../lib/paths.js'
import { LEGACY_CONTENT_HINT } from '../lib/tui.js'
import { loadClientHarness } from './helpers/client-harness.js'

const settle = () => new Promise((resolve) => setImmediate(resolve))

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
  const { cliBadge } = (await loadClientHarness()).exports.helpers
  assert.equal(cliBadge('antigravity'), 'AntiGravity')
  assert.equal(cliBadge('claude'), 'Claude')
  assert.equal(cliBadge(undefined), 'Claude', 'old records without a CLI read as Claude')
  assert.equal(cliBadge('something-else'), 'Claude')
})
