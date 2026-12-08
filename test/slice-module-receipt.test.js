import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseReceipt, RECEIPT_ROLES, verifyReceipt } from '../lib/slice-module/receipt.js'
import { taskBookSha12Of } from '../lib/slice-module/slice-actions.js'
import { writeTaskBook } from '../lib/slice-module/taskbook.js'
import { tempDir } from './helpers/slice-module.js'

/** The fields a receipt cannot leave out, in the order the error text names them. */
const REQUIRED_FIELDS = ['status', 'role', 'artifactPath', 'artifactSha12', 'summary']

/** The fingerprint of one text's bytes, the way the plugin computes it. */
function sha12Of(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12)
}

/** A slice directory with the `results` folder the Tasker and the Reviewer write into. */
async function makeSlice(t, name = 'S01') {
  const root = await tempDir(t, 'receipt-')
  const sliceDir = join(root, name)
  const resultsDir = join(sliceDir, 'results')
  await mkdir(resultsDir, { recursive: true })
  return { root, sliceDir, resultsDir }
}

/** Write one artifact and hand back its path, its fingerprint and the text that was written. */
async function writeArtifact(path, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  await writeFile(path, text, 'utf8')
  return { path, sha12: sha12Of(text), text }
}

/** A delivery file shaped like the one the Tasker task book asks for. */
function implArtifact(extra = {}) {
  return {
    filesTouched: ['lib/slice-module/receipt.js'],
    report: { done: '加了回执校验', issues: '', next: '' },
    scopeRequests: [],
    contractQuestions: [],
    assetRequests: [],
    selfCheck: 'node --test test/slice-module-receipt.test.js',
    ...extra
  }
}

/** A review result shaped like the one the Reviewer task book asks for. */
function reviewArtifact(findings) {
  return {
    checklist: [{ item: '第 1 个问题', answer: 'safe', note: '' }],
    previous: [],
    findings,
    unverifiable: []
  }
}

/** The two findings the review fixtures use: one red, one yellow. */
const TWO_FINDINGS = [
  { severity: 'red', category: 'bug', file: 'lib/slice-module/receipt.js', line: 42 },
  { severity: 'yellow', category: 'other', file: 'lib/slice-module/taskbook.js', line: 160 }
]

/** Run one check and return the message it refused with. */
async function refusalOf(check) {
  try {
    await check()
  } catch (error) {
    return error.message
  }
  return assert.fail('这份回执本该被拒绝，却通过了')
}

test('the module exports the roles a built-in receipt may name', () => {
  assert.deepEqual(RECEIPT_ROLES, ['designer', 'tasker', 'reviewer', 'lead'])
})

test('prose and a fenced code block are refused, and the five required fields are named', async (t) => {
  const { resultsDir } = await makeSlice(t)
  const prose = '我已经改完 lib/slice-module/receipt.js 并跑了测试，'
    + '结果写在 D:/repo/AIOut/demo/S01/results/S01-impl.json，一切正常！'
  const message = await refusalOf(() => verifyReceipt(prose, { role: 'tasker', allowedDirs: [resultsDir] }))
  assert.ok(message.startsWith('slice_module：'), message)
  assert.ok(message.includes('不是合法 JSON 对象'), message)
  for (const field of REQUIRED_FIELDS) assert.ok(message.includes(field), `${field} 没被点名：${message}`)

  // The same answer wrapped in a Markdown fence is just as unusable as the prose itself.
  const fenced = '好了，这是回执：\n```json\n'
    + '{"status":"ok","role":"tasker","artifactPath":"D:/x/S01-impl.json",'
    + '"artifactSha12":"0123456789ab","summary":"完成"}\n```\n'
  const fencedMessage = await refusalOf(() => verifyReceipt(fenced, { role: 'tasker', allowedDirs: [resultsDir] }))
  assert.ok(fencedMessage.includes('不是合法 JSON 对象'), fencedMessage)

  // Parsing on its own refuses the same shapes: prose, a JSON array and an empty answer.
  assert.throws(() => parseReceipt(prose), /不是合法 JSON 对象/)
  assert.throws(() => parseReceipt('[]'), /不是合法 JSON 对象/)
  assert.throws(() => parseReceipt('   '), /不是合法 JSON 对象/)
  assert.throws(() => parseReceipt(null), /不是合法 JSON 对象/)
})

test('parseReceipt takes an object as it arrives and parses a JSON string', () => {
  const value = { status: 'ok', role: 'tasker', artifactPath: 'C:/x.json', artifactSha12: '0123456789ab', summary: '完成' }
  assert.equal(parseReceipt(value), value)
  assert.deepEqual(parseReceipt(`\n${JSON.stringify(value)}\n`), value)
  // A byte order mark in front of a pasted answer does not make it unreadable.
  assert.deepEqual(parseReceipt(`\uFEFF${JSON.stringify(value)}`), value)
})

test('a receipt missing required fields is refused and the missing fields are named', async () => {
  const missing = { role: 'tasker', artifactPath: 'D:/repo/AIOut/demo/S01/results/S01-impl.json' }
  const message = await refusalOf(() => verifyReceipt(missing, { role: 'tasker' }))
  assert.ok(message.startsWith('slice_module：'), message)
  for (const field of ['status', 'artifactSha12', 'summary']) {
    assert.ok(message.includes(field), `${field} 没被点名：${message}`)
  }
  // A status outside the two allowed values is a field problem, not a pass.
  const badStatus = { ...missing, status: 'done', artifactSha12: '0123456789ab', summary: '完成' }
  assert.match(await refusalOf(() => verifyReceipt(badStatus, { role: 'tasker' })), /status 必须是 ok 或 blocked/)
  // An unknown role is refused as well, before any file is touched.
  const badRole = { ...missing, status: 'ok', role: 'planner', artifactSha12: '0123456789ab', summary: '完成' }
  assert.match(await refusalOf(() => verifyReceipt(badRole, {})), /role 必须是/)
})

test('a receipt whose role does not match the step is refused', async (t) => {
  const { resultsDir } = await makeSlice(t)
  const written = await writeArtifact(join(resultsDir, 'S01-impl.json'), implArtifact())
  const receipt = {
    status: 'ok', role: 'reviewer', artifactPath: written.path, artifactSha12: written.sha12, summary: '交回结果'
  }
  const message = await refusalOf(() => verifyReceipt(receipt, { role: 'tasker', allowedDirs: [resultsDir] }))
  assert.ok(message.includes('「reviewer」'), message)
  assert.ok(message.includes('「tasker」'), message)
})

test('minimal valid receipts for the Designer, the Tasker and the Reviewer all pass', async (t) => {
  const { sliceDir, resultsDir } = await makeSlice(t)

  // Designer: design.json plus the design.md it was written from.
  const designMd = await writeArtifact(join(sliceDir, 'design.md'), { md: '# 设计稿' })
  const designJson = await writeArtifact(join(sliceDir, 'design.json'), {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['lib/'],
    risks: ['回执被改过怎么办？'],
    verification: { commands: [], manual: [] },
    questions: ['是否保留旧字段 resultPath 作为兼容别名？']
  })
  const designer = await verifyReceipt({
    status: 'ok',
    role: 'designer',
    artifactPath: designJson.path,
    artifactSha12: designJson.sha12,
    designPath: designMd.path,
    designMdSha12: designMd.sha12,
    summary: '完成 S01 设计稿与 design.json，含 1 条待用户确认问题。',
    questions: ['是否保留旧字段 resultPath 作为兼容别名？']
  }, { role: 'designer', allowedDirs: [sliceDir], expectedDesignPath: designMd.path })
  assert.deepEqual(designer, {
    path: designJson.path,
    sha12: designJson.sha12,
    handoff: { role: 'designer', artifactPath: designJson.path, sha12: designJson.sha12, schemaVersion: 1 }
  })
  assert.equal(designer.handoff.schemaVersion, 1)

  // Tasker: the delivery file, with an empty question list on both sides.
  const impl = await writeArtifact(join(resultsDir, 'S01-impl.json'), implArtifact())
  const tasker = await verifyReceipt({
    status: 'ok',
    role: 'tasker',
    artifactPath: impl.path,
    artifactSha12: impl.sha12,
    summary: '已按设计稿实现回执校验并跑通针对性单测，共改 2 个文件。',
    questions: []
  }, { role: 'tasker', allowedDirs: [resultsDir] })
  assert.deepEqual(tasker.handoff, {
    role: 'tasker', artifactPath: impl.path, sha12: impl.sha12, schemaVersion: 1
  })
  assert.equal(tasker.path, impl.path)
  assert.equal(tasker.sha12, impl.sha12)

  // Reviewer: the result file plus an index whose counts and severities agree with it.
  const review = await writeArtifact(join(resultsDir, 'S01-R1-review.json'), reviewArtifact(TWO_FINDINGS))
  const reviewer = await verifyReceipt({
    status: 'ok',
    role: 'reviewer',
    artifactPath: review.path,
    artifactSha12: review.sha12,
    summary: '第 1 轮审查完成，发现 1 条严重问题与 1 条一般建议。',
    findings: TWO_FINDINGS
  }, { role: 'reviewer', allowedDirs: [resultsDir] })
  assert.deepEqual(reviewer.handoff, {
    role: 'reviewer', artifactPath: review.path, sha12: review.sha12, schemaVersion: 1
  })

  // The receipt may arrive as the child's raw text instead of a parsed object.
  const asText = await verifyReceipt(JSON.stringify({
    status: 'ok', role: 'tasker', artifactPath: impl.path, artifactSha12: impl.sha12, summary: '交回结果'
  }), { role: 'tasker', allowedDirs: [resultsDir] })
  assert.equal(asText.handoff.artifactPath, impl.path)
})

test('a waived Slice accepts the same design file under the lead role', async (t) => {
  const { sliceDir } = await makeSlice(t)
  const designJson = await writeArtifact(join(sliceDir, 'design.json'), {
    focus: 'plugin-dev', focusReason: '用户自己给的范围', risk: 'low',
    split: { needed: false, parts: [] }, scope: ['lib/'], risks: [],
    verification: { commands: [], manual: [] }, questions: []
  })
  const waived = await verifyReceipt({
    status: 'ok',
    role: 'lead',
    artifactPath: designJson.path,
    artifactSha12: designJson.sha12,
    summary: '这一片豁免 Designer，范围由用户直接给出。'
  }, { role: 'lead', allowedDirs: [sliceDir] })
  assert.equal(waived.handoff.role, 'lead')
})

test('a path that leaves the allowed directory or is not a .json file is refused', async (t) => {
  const { sliceDir, resultsDir } = await makeSlice(t)
  const written = await writeArtifact(join(resultsDir, 'S01-impl.json'), implArtifact())
  const receipt = {
    status: 'ok', role: 'tasker', artifactPath: written.path, artifactSha12: written.sha12, summary: '交回结果'
  }

  // `..` up and out of the Slice: the resolved path is not inside the allowed directory.
  const escaped = { ...receipt, artifactPath: join(sliceDir, '..', 'S02', 'results', 'S02-impl.json') }
  const escapeMessage = await refusalOf(() => verifyReceipt(escaped, { role: 'tasker', allowedDirs: [resultsDir] }))
  assert.ok(escapeMessage.includes('必须放在'), escapeMessage)
  assert.ok(escapeMessage.includes(resultsDir), escapeMessage)

  // A `.json` file outside the allowed directory is refused the same way.
  const outside = { ...receipt, artifactPath: join(sliceDir, 'design.json') }
  assert.match(await refusalOf(() => verifyReceipt(outside, { role: 'tasker', allowedDirs: [resultsDir] })), /必须放在/)

  // A path that is not absolute, and a file that is not `.json`.
  const relative = { ...receipt, artifactPath: 'results/S01-impl.json' }
  assert.match(await refusalOf(() => verifyReceipt(relative, { role: 'tasker', allowedDirs: [resultsDir] })), /必须是绝对路径/)
  const wrongExtension = { ...receipt, artifactPath: join(resultsDir, 'S01-impl.txt') }
  assert.match(await refusalOf(() => verifyReceipt(wrongExtension, { role: 'tasker', allowedDirs: [resultsDir] })), /必须是 \.json 文件/)
})

test('a link that points out of the allowed directory is refused', async (t) => {
  const { root, resultsDir } = await makeSlice(t)
  const outside = join(root, 'outside')
  await mkdir(outside, { recursive: true })
  const written = await writeArtifact(join(outside, 'S01-impl.json'), implArtifact())
  const link = join(resultsDir, 'linked')
  try {
    await symlink(outside, link, 'junction')
  } catch (error) {
    t.skip(`这个系统不允许建目录链接（${error?.code ?? '未知原因'}）`)
    return
  }
  // The written path looks like it is inside `results/`; only the real path shows the escape.
  const receipt = {
    status: 'ok', role: 'tasker', artifactPath: join(link, 'S01-impl.json'), artifactSha12: written.sha12, summary: '交回结果'
  }
  assert.match(await refusalOf(() => verifyReceipt(receipt, { role: 'tasker', allowedDirs: [resultsDir] })), /必须放在/)
})

test('a fingerprint that is badly written or does not match the file is refused', async (t) => {
  const { resultsDir } = await makeSlice(t)
  const written = await writeArtifact(join(resultsDir, 'S01-impl.json'), implArtifact())
  const receipt = {
    status: 'ok', role: 'tasker', artifactPath: written.path, artifactSha12: written.sha12, summary: '交回结果'
  }

  // Twelve lowercase hex characters, or nothing.
  for (const bad of ['0123456789AB', '0123456789a', '0123456789abc', 'zzzzzzzzzzzz', '']) {
    const message = await refusalOf(() => verifyReceipt(
      { ...receipt, artifactSha12: bad }, { role: 'tasker', allowedDirs: [resultsDir] }
    ))
    assert.ok(/12 位小写十六进制指纹|缺少必填字段/.test(message), `${bad}：${message}`)
  }

  // The file on disk is what decides, so a made-up fingerprint is caught even when it is well formed.
  const mismatch = await refusalOf(() => verifyReceipt(
    { ...receipt, artifactSha12: '112233445566' }, { role: 'tasker', allowedDirs: [resultsDir] }
  ))
  assert.ok(mismatch.includes('112233445566'), mismatch)
  assert.ok(mismatch.includes(written.sha12), mismatch)
  assert.ok(mismatch.includes('内容指纹和回执对不上'), mismatch)

  // A file that changed after the child hashed it is caught by the same fingerprint check.
  await writeFile(written.path, `${JSON.stringify(implArtifact({ filesTouched: ['other.js'] }), null, 2)}\n`, 'utf8')
  assert.match(await refusalOf(() => verifyReceipt(receipt, { role: 'tasker', allowedDirs: [resultsDir] })), /对不上/)
})

test('a delivery file that is not a JSON object is refused', async (t) => {
  const { resultsDir } = await makeSlice(t)
  const path = join(resultsDir, 'S01-impl.json')
  const text = '我把回执校验做完了，测试也过了。\n'
  await writeFile(path, text, 'utf8')
  const receipt = {
    status: 'ok', role: 'tasker', artifactPath: path, artifactSha12: sha12Of(text), summary: '交回结果'
  }
  const message = await refusalOf(() => verifyReceipt(receipt, { role: 'tasker', allowedDirs: [resultsDir] }))
  assert.ok(message.includes('不是合法 JSON'), message)
  assert.ok(message.includes(path), message)
})

test('a reviewer index that does not add up is refused', async (t) => {
  const { resultsDir } = await makeSlice(t)
  const review = await writeArtifact(join(resultsDir, 'S01-R1-review.json'), reviewArtifact(TWO_FINDINGS))
  const receipt = {
    status: 'ok',
    role: 'reviewer',
    artifactPath: review.path,
    artifactSha12: review.sha12,
    summary: '审查全部通过，没有发现任何问题。'
  }

  // Zero findings in the receipt, two in the result file.
  const count = await refusalOf(() => verifyReceipt(
    { ...receipt, findings: [] }, { role: 'reviewer', allowedDirs: [resultsDir] }
  ))
  assert.ok(count.includes('2 条'), count)
  assert.ok(count.includes('回执里的摘要字段与产物文件内容不一致'), count)

  // The same number of findings, but the severities are shuffled.
  const shuffled = [{ ...TWO_FINDINGS[0] }, { ...TWO_FINDINGS[1], severity: 'green' }]
  const severity = await refusalOf(() => verifyReceipt(
    { ...receipt, findings: shuffled }, { role: 'reviewer', allowedDirs: [resultsDir] }
  ))
  // Only the levels that really differ are named, so the Lead sees what to fix.
  assert.ok(severity.includes('yellow 级'), severity)
  assert.ok(severity.includes('green 级'), severity)
  assert.equal(severity.includes('red 级'), false, severity)

  // Matching counts and severities pass.
  await verifyReceipt({ ...receipt, findings: TWO_FINDINGS }, { role: 'reviewer', allowedDirs: [resultsDir] })
})

test('open questions have to agree with the array the artifact keeps them in', async (t) => {
  const { sliceDir, resultsDir } = await makeSlice(t)

  // A Designer hands over `design.json.questions`.
  const designJson = await writeArtifact(join(sliceDir, 'design.json'), {
    focus: 'plugin-dev', focusReason: '只改插件自己', risk: 'medium',
    split: { needed: false, parts: [] }, scope: ['lib/'], risks: [],
    verification: { commands: [], manual: [] }, questions: ['要不要保留 resultPath？']
  })
  const designer = {
    status: 'ok', role: 'designer', artifactPath: designJson.path, artifactSha12: designJson.sha12, summary: '交回设计'
  }
  const designMessage = await refusalOf(() => verifyReceipt(
    { ...designer, questions: [] }, { role: 'designer', allowedDirs: [sliceDir] }
  ))
  assert.ok(designMessage.includes('1 条'), designMessage)
  await verifyReceipt({ ...designer, questions: ['要不要保留 resultPath？'] }, { role: 'designer', allowedDirs: [sliceDir] })

  // A Tasker hands over the delivery file's `contractQuestions`.
  const impl = await writeArtifact(join(resultsDir, 'S01-impl.json'), implArtifact({ contractQuestions: ['要不要改契约？'] }))
  const tasker = {
    status: 'ok', role: 'tasker', artifactPath: impl.path, artifactSha12: impl.sha12, summary: '交回结果'
  }
  const taskerMessage = await refusalOf(() => verifyReceipt(
    { ...tasker, questions: [] }, { role: 'tasker', allowedDirs: [resultsDir] }
  ))
  assert.ok(taskerMessage.includes('contractQuestions'), taskerMessage)
  await verifyReceipt({ ...tasker, questions: ['要不要改契约？'] }, { role: 'tasker', allowedDirs: [resultsDir] })
})

test('a blocked receipt needs a file that records the reason', async (t) => {
  const { resultsDir } = await makeSlice(t)

  // No artifact at all: the Lead has to take the reason back, so this is not a finished step.
  const bare = await refusalOf(() => verifyReceipt({
    status: 'blocked', role: 'tasker', artifactPath: null, artifactSha12: null, summary: '范围外要改 lib/config.js'
  }, { role: 'tasker', allowedDirs: [resultsDir] }))
  assert.ok(bare.includes('报告了阻塞'), bare)
  assert.ok(bare.includes('范围外要改 lib/config.js'), bare)

  // A file that records nothing about the block is refused just the same.
  const empty = await writeArtifact(join(resultsDir, 'S01-impl.json'), implArtifact())
  const noReason = await refusalOf(() => verifyReceipt({
    status: 'blocked', role: 'tasker', artifactPath: empty.path, artifactSha12: empty.sha12, summary: '被卡住了'
  }, { role: 'tasker', allowedDirs: [resultsDir] }))
  assert.ok(noReason.includes('没有写清阻塞原因'), noReason)

  // A file that does record the block is accepted.
  const recorded = await writeArtifact(join(resultsDir, 'S01-blocked.json'), implArtifact({
    scopeRequests: [{ paths: ['lib/config.js'], reason: '要改默认配置' }]
  }))
  const accepted = await verifyReceipt({
    status: 'blocked', role: 'tasker', artifactPath: recorded.path, artifactSha12: recorded.sha12, summary: '要改范围外的配置'
  }, { role: 'tasker', allowedDirs: [resultsDir] })
  assert.equal(accepted.handoff.role, 'tasker')
})

test('the task book fingerprint and the design pair are checked when the child sends them', async (t) => {
  const { sliceDir, resultsDir } = await makeSlice(t)
  const impl = await writeArtifact(join(resultsDir, 'S01-impl.json'), implArtifact())
  const receipt = {
    status: 'ok', role: 'tasker', artifactPath: impl.path, artifactSha12: impl.sha12, summary: '交回结果'
  }

  // The task book fingerprint catches a child that read an older book.
  const stale = await refusalOf(() => verifyReceipt(
    { ...receipt, taskBookSha12: 'aaaaaaaaaaaa' },
    { role: 'tasker', allowedDirs: [resultsDir], expectedTaskBookSha12: 'bbbbbbbbbbbb' }
  ))
  assert.ok(stale.includes('aaaaaaaaaaaa'), stale)
  assert.ok(stale.includes('bbbbbbbbbbbb'), stale)
  await verifyReceipt(
    { ...receipt, taskBookSha12: 'bbbbbbbbbbbb' },
    { role: 'tasker', allowedDirs: [resultsDir], expectedTaskBookSha12: 'bbbbbbbbbbbb' }
  )
  // A task book fingerprint in the wrong shape is refused before it is compared.
  assert.match(await refusalOf(() => verifyReceipt(
    { ...receipt, taskBookSha12: 'BBBBBBBBBBBB' },
    { role: 'tasker', allowedDirs: [resultsDir], expectedTaskBookSha12: 'bbbbbbbbbbbb' }
  )), /taskBookSha12 必须是 12 位小写十六进制指纹/)

  // A Designer pointing at another design.md than the one it was given is refused.
  const md = await writeArtifact(join(sliceDir, 'design.md'), { md: '# 设计稿' })
  const other = await writeArtifact(join(sliceDir, 'design-other.md'), { md: '# 另一份设计稿' })
  const designJson = await writeArtifact(join(sliceDir, 'design.json'), {
    focus: 'plugin-dev', focusReason: '只改插件自己', risk: 'medium',
    split: { needed: false, parts: [] }, scope: ['lib/'], risks: [],
    verification: { commands: [], manual: [] }, questions: []
  })
  const designer = {
    status: 'ok',
    role: 'designer',
    artifactPath: designJson.path,
    artifactSha12: designJson.sha12,
    summary: '交回设计',
    designPath: other.path,
    designMdSha12: other.sha12
  }
  const wrongPath = await refusalOf(() => verifyReceipt(designer, {
    role: 'designer', allowedDirs: [sliceDir], expectedDesignPath: md.path
  }))
  assert.ok(wrongPath.includes(md.path), wrongPath)

  // The right path with a fingerprint of another file is refused by the byte check.
  const wrongFingerprint = await refusalOf(() => verifyReceipt(
    { ...designer, designPath: md.path, designMdSha12: other.sha12 },
    { role: 'designer', allowedDirs: [sliceDir], expectedDesignPath: md.path }
  ))
  assert.ok(wrongFingerprint.includes('designMdSha12'), wrongFingerprint)
  await verifyReceipt(
    { ...designer, designPath: md.path, designMdSha12: md.sha12 },
    { role: 'designer', allowedDirs: [sliceDir], expectedDesignPath: md.path }
  )

  // A path that is not a `.md` file, and a fingerprint with no path to check it against.
  assert.match(await refusalOf(() => verifyReceipt(
    { ...designer, designPath: designJson.path, designMdSha12: '' },
    { role: 'designer', allowedDirs: [sliceDir] }
  )), /designPath 必须是 \.md 文件/)
  const orphan = {
    status: 'ok', role: 'designer', artifactPath: designJson.path, artifactSha12: designJson.sha12,
    summary: '交回设计', designMdSha12: md.sha12
  }
  assert.match(await refusalOf(() => verifyReceipt(orphan, { role: 'designer', allowedDirs: [sliceDir] })), /designPath/)
})

test('a task book fingerprint is checked against its body, not against the whole file', async (t) => {
  const root = await tempDir(t, 'task-book-')
  const path = join(root, 'task.md')
  const prompt = '# 任务书\n\n把这段正文的指纹写进回执。\n'
  const written = await writeTaskBook(path, prompt)
  // The value a child copies out of the book is the prompt's fingerprint, so reading the same book back
  // has to answer that value even though the file also carries the block that shows it.
  assert.equal(await taskBookSha12Of(path), written.sha12)
  assert.notEqual(await taskBookSha12Of(path), sha12Of(await readFile(path, 'utf8')))

  // A well-formed value that no longer matches the body above it is not a fingerprint at all.
  const text = await readFile(path, 'utf8')
  const stale = sha12Of(`${prompt}改`)
  assert.notEqual(stale, written.sha12)
  await writeFile(path, text.replace(`sha12: ${written.sha12}`, `sha12: ${stale}`), 'utf8')
  assert.equal(await taskBookSha12Of(path), '')
})
