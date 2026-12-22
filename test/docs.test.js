import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_PLAIN_WORDS, SKILL_MODULES } from '../lib/config.js'
import { ACTION_NAMES } from '../lib/slice-module/tool.js'
import { NATIVE_EXECUTOR_ALLOWED_ACTIONS } from '../lib/slice-module/native-exec.js'
import { LEAD_OPERATIONS } from '../lib/slice-module/delivery-consent.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const DOCS_ROOT = path.join(ROOT, 'docs/')
const DOCS = [
  'INDEX.md', 'coding/standard.md', 'coding/cpp.md', 'coding/csharp.md', 'coding/shader.md',
  'module/lead-guide.md', 'module/actions.md', 'module/designer-guide.md',
  'patch-delivery/standard.md', 'review/review-standard.md', 'diagrams/standard.md',
  'shared/plain-language.md', 'shared/agent-dispatch.md', 'global-agents-entry.md'
]
const SKILL_FILES = readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join('skills', entry.name, 'SKILL.md'))
const RULES = JSON.parse(readFileSync(new URL('./fixtures/rule-anchors.json', import.meta.url), 'utf8'))
const readDoc = (rel) => readFileSync(path.join(DOCS_ROOT, rel), 'utf8')
const existsDoc = (rel) => existsSync(path.join(DOCS_ROOT, rel))
const readText = (rel) => readFileSync(path.join(ROOT, rel), 'utf8')
/** Byte budget of a doc: a CRLF checkout must measure the same as an LF one. */
const lfBytes = (text) => Buffer.byteLength(String(text).replace(/\r\n/g, '\n'))

// Runtime docs only; docs/superpowers/** holds design/plan documents and is intentionally excluded.
const TEXT_FILES = [...DOCS.map((rel) => 'docs/' + rel), ...SKILL_FILES, 'README.md']

test('every planned doc exists', () => {
  for (const rel of DOCS) assert.ok(existsDoc(rel), `missing docs/${rel}`)
})

test('no section sign outside INDEX.md', () => {
  for (const rel of DOCS) {
    if (rel === 'INDEX.md') continue
    assert.equal(readDoc(rel).includes('§'), false, `unexpected § in docs/${rel}`)
  }
})

test('no stale draft references', () => {
  const stale = /development-guide\.md|diagram-guide\.md|同目录|~\/\.dsh\/AGENTS\.md 第|~\/\.dsh\/model-roles\.yml|落盘时回写|slice_pipeline_run|agentDispatchMode|designProvenance|plan\.json/
  for (const rel of DOCS) assert.doesNotMatch(readDoc(rel), stale, `stale reference in docs/${rel}`)
})

test('relative markdown links resolve', () => {
  const link = /\]\((?!https?:|#)([^)#]+)(#[^)]*)?\)/g
  for (const rel of DOCS) {
    const fromDir = path.dirname(path.join(DOCS_ROOT, rel))
    for (const match of readDoc(rel).matchAll(link)) {
      const target = match[1].trim()
      assert.ok(existsSync(path.resolve(fromDir, target)), `${rel} -> ${target}`)
    }
  }
})

test('every rule anchor lands in its expected doc', () => {
  // 锚点比对忽略行内代码的反引号与空白：规范里把 `.h` / `.hpp` 写成行内代码是允许的，
  // 规则文本本身不该因为一次排版调整就被判定为丢失。
  const squash = (value) => value.replace(/[`\s]/g, '')
  for (const { anchor, files } of RULES) {
    for (const file of files) {
      assert.ok(squash(readDoc(file)).includes(squash(anchor)), `missing "${anchor}" in docs/${file}`)
    }
  }
})

test('every action has exactly one title in the action reference', () => {
  const titles = [...readDoc('module/actions.md').matchAll(/^### `([^`]+)`$/gm)].map((match) => match[1])
  // Both directions: an action without a section leaves the Lead without instructions, and a section
  // without an action documents something the tool cannot do.
  assert.deepEqual([...titles].sort(), [...ACTION_NAMES].sort())
  assert.equal(new Set(titles).size, titles.length, 'one heading per action, not two')
})

test('global entry template fits 3,500 bytes and routes the three skills', () => {
  const text = readDoc('global-agents-entry.md')
  assert.ok(lfBytes(text) <= 3500, `global-agents-entry.md is ${lfBytes(text)} bytes (limit 3500)`)
  const skills = Object.keys(SKILL_MODULES)
  assert.equal(skills.length, 3)
  for (const skill of skills) {
    assert.ok(text.includes('`' + skill + '`'), `global entry does not route ${skill}`)
  }
})

test('doc byte budgets ignore CRLF line endings', () => {
  const lf = '第一行\n第二行\n'
  const crlf = lf.replace(/\n/g, '\r\n')
  assert.equal(lfBytes(lf), lfBytes(crlf))
  assert.ok(Buffer.byteLength(crlf) > lfBytes(crlf))
})

test('language standards stay inside their byte budgets', () => {
  const budgets = { 'coding/cpp.md': 6000, 'coding/csharp.md': 4500, 'coding/shader.md': 4500 }
  for (const [rel, limit] of Object.entries(budgets)) {
    const bytes = lfBytes(readDoc(rel))
    assert.ok(bytes <= limit, `${rel} is ${bytes} bytes (limit ${limit})`)
  }
})

test('the shared coding standard stays a thin cross-domain base', () => {
  // A thin shared base is what keeps the runtime and editor clauses out of every reader's context;
  // the budget fails the build when the domain-specific sections grow back into this file.
  const bytes = lfBytes(readDoc('coding/standard.md'))
  assert.ok(bytes <= 8000, `coding/standard.md is ${bytes} bytes (limit 8000)`)
})

test('review guide stays compact and keeps the findings language rule', () => {
  const text = readDoc('review/review-standard.md')
  assert.ok(lfBytes(text) <= 12000, `review-standard.md is ${lfBytes(text)} bytes (limit 12000)`)
  assert.match(text, /现象/, 'review guide must keep the findings language rule')
  assert.match(text, /建议/, 'review guide must keep the findings language rule')
  assert.doesNotMatch(text, /sandbox_permissions/, 'tool rules do not belong in the review guide')
})

// --- plain-language check -------------------------------------------------

/**
 * Lines of `text` with code fences dropped and inline code removed, keeping 1-based line numbers.
 * @param text - markdown source
 * @returns `[{ line, text }]` for the prose lines only
 */
function proseLines(text) {
  const lines = []
  let inFence = false
  String(text).split('\n').forEach((raw, index) => {
    if (raw.trimStart().startsWith('```')) {
      inFence = !inFence
      return
    }
    if (inFence) return
    lines.push({ line: index + 1, text: raw.replace(/`[^`]*`/g, '') })
  })
  return lines
}

/** ASCII words match as whole words; Chinese words match as substrings. */
function findPlainWords(text) {
  const ascii = DEFAULT_PLAIN_WORDS.filter((word) => /^[A-Za-z0-9]+$/.test(word))
    .map((word) => ({ word, pattern: new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i') }))
  const literal = DEFAULT_PLAIN_WORDS.filter((word) => !/^[A-Za-z0-9]+$/.test(word))
  const hits = []
  for (const { line, text: prose } of proseLines(text)) {
    if (prose.startsWith('- 禁用词：')) continue
    for (const { word, pattern } of ascii) if (pattern.test(prose)) hits.push({ line, word })
    for (const word of literal) if (prose.includes(word)) hits.push({ line, word })
  }
  return hits
}

test('documentation prose avoids the plain-word list', () => {
  for (const rel of TEXT_FILES) {
    const hits = findPlainWords(readText(rel))
    assert.deepEqual(hits.map((hit) => `${rel}:${hit.line} ${hit.word}`), [], `${rel} uses banned words`)
  }
})

test('plain-word check really catches the bad examples', () => {
  const sortHits = (hits) => hits.map((hit) => `${hit.line} ${hit.word}`).sort()
  assert.deepEqual(sortHits(findPlainWords('这段文字里出现了门禁和 findings。')), ['1 findings', '1 门禁'])
  assert.deepEqual(findPlainWords('正文安全，`门禁` 和 `findings` 是行内代码。'), [])
  assert.deepEqual(findPlainWords('```\n门禁 findings\n```\n正文安全。'), [])
  assert.deepEqual(findPlainWords('- 禁用词：门禁、findings\n正文安全。'), [])
})

// --- retired dual-root wording -------------------------------------------

// The ordinary entry is one session tree: the technical root names a direct, continuable execution
// Lead with `start-confirmation` + `executorName`. The old dual-root creation, pairing, cross-root
// relay, upgrade, team-v2 switch, private isolation write area and branch integration are gone, so
// user docs must not keep advertising them. Only a short legacy note about old records staying
// read-only ("旧双根记录") is allowed.
const RETIRED_MECHANISM_WORDS = [
  'team-v2', 'deliveryMode', 'p4PreRegister', 'taskGuidance', 'rootRelay', 'relaySources',
  'workspaceModuleGroupsOf', '私有隔离', '隔离写区', '分支合并', '创建并配对', '配对执行根',
  '升级为技术根', '升级技术根', '跨根', '建根', '执行根'
]

/** Lines of `text` that still advertise a retired dual-root mechanism. */
function retiredMechanismHits(text) {
  const hits = []
  String(text).split('\n').forEach((line, index) => {
    for (const word of RETIRED_MECHANISM_WORDS) if (line.includes(word)) hits.push({ line: index + 1, word })
    if (/(?<!旧)双根/.test(line)) hits.push({ line: index + 1, word: '双根（只允许说明旧双根记录）' })
    if (/leadOperation[^。\n]{0,24}upgrade/.test(line)) hits.push({ line: index + 1, word: 'leadOperation upgrade' })
  })
  return hits
}

test('retired dual-root mechanisms are not advertised in user docs or injection', () => {
  for (const rel of [...TEXT_FILES, 'lib/inject.js']) {
    const hits = retiredMechanismHits(readText(rel))
    assert.deepEqual(hits.map((hit) => `${rel}:${hit.line} ${hit.word}`), [], `${rel} still advertises a retired mechanism`)
  }
})

test('native team guide matches the executor boundary and lead operations', () => {
  const guide = readDoc('module/lead-guide.md')
  const start = guide.indexOf('### 6.7 ')
  const end = guide.indexOf('### 6.8 ')
  assert.ok(start > 0 && end > start, 'lead-guide must keep sections 6.7 and 6.8')
  const section = guide.slice(start, end)
  // The allow-list in native-exec.js and the tool's action table are the source of truth: every
  // allowed executor action and every root-reserved action has to be named in the native team guide.
  const reserved = ACTION_NAMES.filter((action) => !NATIVE_EXECUTOR_ALLOWED_ACTIONS.includes(action))
  for (const action of NATIVE_EXECUTOR_ALLOWED_ACTIONS) {
    assert.ok(section.includes('`' + action + '`'), `lead-guide 6.7 misses allowed action ${action}`)
  }
  for (const action of reserved) {
    assert.ok(section.includes(action), `lead-guide 6.7 misses root-reserved action ${action}`)
  }
  for (const needle of [
    'taskBookPath', 'sha12', 'dispatchMessage', 'dispatchHint', '第一次签发交接',
    'resultPath', 'receipt', '完整路径'
  ]) {
    assert.ok(section.includes(needle), `lead-guide 6.7 misses ${needle}`)
  }
  // The retired dual-root upgrade operation must not come back into the human-operation table.
  assert.deepEqual([...LEAD_OPERATIONS], ['start-confirmation', 'revoke', 'rollback', 'design-confirmation', 'acceptance'])
})

test('native dual-Lead mode spawns the executor before slicing for the outline and reuses it', () => {
  const guide = readDoc('module/lead-guide.md')
  const section = guide.slice(guide.indexOf('### 6.7 '), guide.indexOf('### 6.8 '))
  for (const needle of [
    '使用双 Lead', 'roles.task', 'reasoningEfforts.task', '切片前', '只读勘察', '重复起草',
    '优先复用', '汇总 Tasker', '不占这份任务号', '续聊中断与重新授权', 'userOwned', '重新授权'
  ]) {
    assert.ok(section.includes(needle), `lead-guide 6.7 misses ${needle}`)
  }
  for (const rel of ['README.md', 'docs/INDEX.md', 'skills/slice-module/SKILL.md']) {
    const text = readText(rel)
    for (const needle of ['使用双 Lead', '切片前', '重复起草']) {
      assert.ok(text.includes(needle), `${rel} misses ${needle}`)
    }
  }
  // The restored pure computation re-exports stay documented as compatibility helpers, not authority.
  assert.ok(guide.includes('delivery-composition'))
  assert.ok(guide.includes('baselineTreeDigestOf'))
  assert.ok(guide.includes('takeoverOf'))
})

test('retired-mechanism check catches the bad examples', () => {
  assert.deepEqual(retiredMechanismHits('旧双根记录只读提示，不接管。'), [])
  assert.deepEqual(retiredMechanismHits('普通入口不需要 team-v2。').map((hit) => hit.word), ['team-v2'])
  assert.deepEqual(
    retiredMechanismHits("先 leadOperation: 'upgrade' 再建根。").map((hit) => hit.word).sort(),
    ['leadOperation upgrade', '建根'].sort()
  )
  assert.deepEqual(retiredMechanismHits('普通入口直接 host-operation 的 start-confirmation。'), [])
})

// --- Mermaid check --------------------------------------------------------

const MERMAID_TYPES = /^(?:flowchart|sequenceDiagram|classDiagram|stateDiagram-v2|stateDiagram|erDiagram|gantt|pie|journey|timeline|mindmap|gitGraph|quadrantChart|requirementDiagram|c4Context|c4Container|c4Component|c4Dynamic|c4Deployment|block|packet|architecture-beta|sankey-beta|xychart-beta|zenuml)(?=\s|$)/

/** Whether the first content line of a mermaid fence is a legal diagram keyword. */
function mermaidHeadlineOk(firstLine) {
  return MERMAID_TYPES.test(String(firstLine ?? '').trim())
}

/** First content line of every mermaid fence that has content; null for empty fences. */
function mermaidHeads(text) {
  const heads = []
  const lines = String(text).split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].trimStart().startsWith('```mermaid')) continue
    for (let next = index + 1; next < lines.length; next += 1) {
      if (lines[next].trim() === '```') break
      if (lines[next].trim() === '') continue
      heads.push({ line: next + 1, head: lines[next].trim() })
      break
    }
  }
  return heads
}

test('every mermaid fence starts with a legal diagram keyword', () => {
  for (const rel of TEXT_FILES) {
    const bad = mermaidHeads(readText(rel))
      .filter((item) => !mermaidHeadlineOk(item.head))
      .map((item) => `${rel}:${item.line} ${item.head}`)
    assert.deepEqual(bad, [], `${rel} has a mermaid fence whose first line is not a diagram type`)
  }
})

test('mermaid check really rejects the bad examples', () => {
  for (const bad of ['graph TD', '%%{init: {}}%%', '---', 'block-beta']) {
    assert.equal(mermaidHeadlineOk(bad), false, bad)
  }
  for (const good of ['flowchart TB', 'sequenceDiagram', 'stateDiagram-v2']) {
    assert.equal(mermaidHeadlineOk(good), true, good)
  }
  assert.deepEqual(mermaidHeads('```mermaid\nflowchart TB\n  A["x"]\n```'), [{ line: 2, head: 'flowchart TB' }])
})
