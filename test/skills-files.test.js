import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SKILL_MODULES, readConfig } from '../lib/config.js'
import { MODULE_HEADING, PIPELINE_HEADING } from '../lib/inject.js'
import { createSkillProvider } from '../lib/skills.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const SKILLS_DIR = join(ROOT, 'skills')
const SKILLS = Object.keys(SKILL_MODULES).sort()
const STALE_DRAFTS = /development-guide\.md|diagram-guide\.md|~\/\.dsh\/model-roles\.yml|slice_pipeline_run/

const readSkill = (name) => readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8')

/** The injected block is appended last; a body may also quote the heading by name. */
const injectedBlock = (content, heading) => content.slice(content.lastIndexOf(heading))

/** Count content lines, ignoring one trailing newline. */
function lineCount(text) {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines.length
}

function parseFrontmatter(text) {
  const normalized = String(text).replace(/\r\n/g, '\n')
  assert.ok(normalized.startsWith('---\n'), 'SKILL.md must open with a frontmatter block')
  const end = normalized.indexOf('\n---', 3)
  assert.notEqual(end, -1, 'frontmatter block must be closed')
  const block = normalized.slice(3, end)
  const body = normalized.slice(end + 4).replace(/^\n+/, '')
  const keys = []
  const metadata = {}
  for (const line of block.split('\n')) {
    if (!line.trim()) continue
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim())
    assert.ok(match, `unparseable frontmatter line: ${line}`)
    let value = match[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    keys.push(match[1])
    metadata[match[1]] = value
  }
  return { keys, metadata, body }
}

test('skills dir holds exactly the three module skills', () => {
  const dirs = readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
  assert.deepEqual(dirs, SKILLS)
  assert.deepEqual(dirs, ['slice-diagrams', 'slice-module', 'slice-review'])
})

test('frontmatter names match dirs; only the three scalar keys; values single-line', () => {
  for (const name of SKILLS) {
    const { keys, metadata } = parseFrontmatter(readSkill(name))
    assert.deepEqual(keys.slice().sort(), ['description', 'name', 'whenToUse'], `${name} frontmatter keys`)
    assert.equal(metadata.name, name)
    for (const key of ['name', 'description', 'whenToUse']) {
      assert.ok(metadata[key].length > 0, `${name}: empty ${key}`)
      assert.equal(metadata[key].includes('\n'), false, `${name}: multi-line ${key}`)
    }
  }
})

test('line budgets', () => {
  for (const name of SKILLS) {
    const limit = name === 'slice-module' ? 100 : 80
    const lines = lineCount(readSkill(name))
    assert.ok(lines <= limit, `${name}/SKILL.md has ${lines} lines (limit ${limit})`)
  }
})

test('description + whenToUse budgets', () => {
  let total = 0
  for (const name of SKILLS) {
    const { metadata } = parseFrontmatter(readSkill(name))
    const bytes = Buffer.byteLength(metadata.description) + Buffer.byteLength(metadata.whenToUse)
    assert.ok(bytes <= 400, `${name}: description + whenToUse = ${bytes} bytes (limit 400)`)
    total += bytes
  }
  assert.ok(total <= 2400, `three skills total ${total} bytes (limit 2400)`)
})

test('no SKILL cites removed drafts, the old role file or the old tool', () => {
  for (const name of SKILLS) {
    const { body } = parseFrontmatter(readSkill(name))
    assert.doesNotMatch(body, STALE_DRAFTS, `${name} cites a removed draft, role file or tool`)
  }
})

test('real plugin: three skills, module blocks within budget', async () => {
  const provider = createSkillProvider({
    name: 'dsh-slice-pipeline', pluginRoot: ROOT, getConfig: () => readConfig({})
  })
  const list = await provider.list({})
  assert.equal(list.length, 3)
  assert.deepEqual(list.map((candidate) => candidate.name).sort(), SKILLS)
  for (const candidate of list) {
    const skill = await provider.get(candidate, {})
    if (candidate.name === 'slice-module') {
      const block = injectedBlock(skill.content, PIPELINE_HEADING)
      assert.ok(block.includes('- 工具 slice_module：'), 'slice-module block must name the tool')
      assert.ok(block.includes('docs/module/lead-guide.md'), 'slice-module block must carry the lead guide path')
      assert.ok(block.includes('docs/module/actions.md'), 'slice-module block must carry the actions path')
      assert.equal(block.includes('（缺失）'), false, 'slice-module block reports a missing doc')
      assert.ok(block.includes('- 每个 Slice 的预算：最多修 2 轮、最多派发 10 次'), 'slice-module block must summarize the budget')
      assert.ok(Buffer.byteLength(block) <= 3500, `slice-module block is ${Buffer.byteLength(block)} bytes`)
    } else {
      assert.ok(skill.content.includes('状态：ok'), `${candidate.name} must report 状态：ok`)
      assert.equal(skill.content.includes('状态：missingDoc'), false, `${candidate.name} reports missingDoc`)
      const block = injectedBlock(skill.content, MODULE_HEADING)
      assert.ok(lineCount(block) <= 15, `${candidate.name} block has ${lineCount(block)} lines`)
      assert.ok(Buffer.byteLength(block) <= 1500, `${candidate.name} block is ${Buffer.byteLength(block)} bytes`)
    }
  }
})

test('slice-module skill carries the native team call chain and its boundaries', () => {
  const body = parseFrontmatter(readSkill('slice-module')).body
  for (const needle of [
    'start-confirmation', 'executorName', '第一次签发交接', '执行 Lead',
    '不调用 `slice_module`', 'resultPath', 'receipt', 'design-confirm', 'accept',
    '旧双根', '只读提示'
  ]) {
    assert.ok(body.includes(needle), `slice-module SKILL must mention ${needle}`)
  }
  assert.ok(body.includes('6.7'), 'slice-module SKILL must point at the native team guide')
})

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

test('README and INDEX describe the module tool and package layout', () => {
  const readme = read('README.md')
  for (const needle of ['slice_module', 'lib/slice-module/', 'tool-schema.js']) {
    assert.ok(readme.includes(needle), `README must mention ${needle}`)
  }
  assert.ok(read('docs/INDEX.md').includes('slice_module'))
})
