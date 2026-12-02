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
