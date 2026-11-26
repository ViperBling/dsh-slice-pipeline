import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPipelineTool } from '../lib/pipeline-tool.js'
import { readConfig } from '../lib/config.js'
import { ROLES, fakeModules } from './helpers/fixtures.js'

const ROOT = join(process.cwd())
const SCRIPT = join(ROOT, 'skills', 'slice-pipeline', 'slice-pipeline.js')

function toolWith(config) {
  const engine = { start: () => { throw new Error('engine must not start') } }
  return createPipelineTool({
    pluginRoot: ROOT,
    getConfig: () => readConfig(config),
    engine,
    resolve: async () => Object.fromEntries(Object.entries(fakeModules()).map(([key, value]) => [key, { ...value, missing: [] }])),
    readScript: async () => readFile(SCRIPT, 'utf8'),
    logger: { warn() {} }
  }).definition
}

const CONTEXT = { repoRoot: 'C:/w', outDir: 'C:/w/AIOut/t', taskName: 't' }
const EXEC = { agent: { id: 'a1' } }
const PLAN = {
  summary: 's', interfaceContract: 'c',
  slices: [{ id: 'S1', title: 'T1', scope: 'x', acceptance: 'a', research: { symbols: [], files: [], forbidden: [], verify: [] } }]
}

test('external designer enabled rejects plain design without render/code two-step', async () => {
  const tool = toolWith({
    externalAgents: { designer: { enabled: true, cli: 'claude', model: '' } }
  })
  await assert.rejects(
    () => tool.execute({ mode: 'design', requirement: 'r', discussionDigest: 'd', ...CONTEXT }, EXEC),
    /renderDesign/
  )
})

test('external agent config rejects batch modes instead of silently using DSH', async () => {
  const tool = toolWith({
    externalAgents: { reviewer: { enabled: true, cli: 'claude', model: '' } }
  })
  await assert.rejects(
    () => tool.execute({ mode: 'plan-only', requirement: 'r', ...CONTEXT }, EXEC),
    /只支持逐阶段/
  )
})

test('review refuses a patch whose added lines leak the slice id/title', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slice-leak-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(PLAN))
    await writeFile(docPath, '# 薄文档')
    await writeFile(patchPath, [
      'diff --git a/lib/x.js b/lib/x.js',
      '--- a/lib/x.js',
      '+++ b/lib/x.js',
      '@@ -1 +1,2 @@',
      '+// S1: 这是本片改动',
      '+const value = 1'
    ].join('\n'))
    const tool = toolWith({})
    await assert.rejects(
      () => tool.execute({
        mode: 'review', planFile, sliceId: 'S1', round: 1, userFeedback: '',
        patchPath, docPath, outDir,
        impl: { sliceId: 'S1', patchPath, docPath, verifyResult: 'exit 0' },
        preflight: 'exit 0', renderReview: true, ...CONTEXT, outDir
      }, EXEC),
      /patch 新增行包含切片信息/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('slice-leak gate does not flag a longer identifier sharing the slice prefix', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slice-prefix-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(PLAN))
    await writeFile(docPath, '# 薄文档')
    await writeFile(patchPath, [
      'diff --git a/lib/x.js b/lib/x.js',
      '--- a/lib/x.js',
      '+++ b/lib/x.js',
      '@@ -1 +1,2 @@',
      '+const S10 = 1',
      '+const value = 2'
    ].join('\n'))
    const tool = toolWith({})
    await assert.rejects(
      () => tool.execute({
        mode: 'review', planFile, sliceId: 'S1', round: 1, userFeedback: '',
        patchPath, docPath, outDir,
        impl: { sliceId: 'S1', patchPath, docPath, verifyResult: 'exit 0' },
        preflight: 'exit 0', renderReview: true, ...CONTEXT, outDir
      }, EXEC),
      /engine must not start/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('slice-leak gate ignores test files but still gates production lines', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slice-test-fixture-'))
  try {
    const outDir = dir
    const planFile = join(dir, 'plan.json')
    const docPath = join(dir, 'S1.md')
    await writeFile(planFile, JSON.stringify(PLAN))
    await writeFile(docPath, '# 薄文档')
    const review = (patchPath) => ({
      mode: 'review', planFile, sliceId: 'S1', round: 1, userFeedback: '',
      patchPath, docPath, outDir,
      impl: { sliceId: 'S1', patchPath, docPath, verifyResult: 'exit 0' },
      preflight: 'exit 0', renderReview: true, ...CONTEXT, outDir
    })
    const tool = toolWith({})
    // 测试 fixture 里写死片名是正常的：门禁不该因此拦下整片。
    const fixturePatch = join(dir, 'fixture.patch')
    await writeFile(fixturePatch, [
      'diff --git a/test/stage-modes.test.js b/test/stage-modes.test.js',
      '--- a/test/stage-modes.test.js',
      '+++ b/test/stage-modes.test.js',
      '@@ -1 +1,2 @@',
      "+  assert.equal(result.sliceId, 'S1')",
      '+  assert.equal(result.ok, true)'
    ].join('\n'))
    await assert.rejects(() => tool.execute(review(fixturePatch), EXEC), /engine must not start/)
    // 同一行出现在生产代码里就必须拦下：豁免范围只有测试文件。
    const prodPatch = join(dir, 'prod.patch')
    await writeFile(prodPatch, [
      'diff --git a/lib/x.js b/lib/x.js',
      '--- a/lib/x.js',
      '+++ b/lib/x.js',
      '@@ -1 +1,2 @@',
      "+const fallback = 'S1'",
      '+const value = 2'
    ].join('\n'))
    await assert.rejects(() => tool.execute(review(prodPatch), EXEC), /patch 新增行包含切片信息/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** Review-request builder for the gate cases below: one plan, one doc, one patch path. */
async function gateFixture(label) {
  const dir = await mkdtemp(join(tmpdir(), label))
  const patchPath = join(dir, 'S1.patch')
  const docPath = join(dir, 'S1.md')
  const planFile = join(dir, 'plan.json')
  await writeFile(planFile, JSON.stringify(PLAN))
  await writeFile(docPath, '# 薄文档')
  const review = (text) => ({
    mode: 'review', planFile, sliceId: 'S1', round: 1, userFeedback: '',
    patchPath, docPath, outDir: dir,
    impl: { sliceId: 'S1', patchPath, docPath, verifyResult: 'exit 0' },
    preflight: 'exit 0', renderReview: true, ...CONTEXT, outDir: dir
  })
  const run = async (text) => {
    await writeFile(patchPath, text)
    return toolWith({}).execute(review(patchPath), EXEC)
  }
  return { dir, run }
}

test('slice-leak gate still scans test names and comments inside test files', async () => {
  const fixture = await gateFixture('slice-test-names-')
  try {
    // 测试名是契约里点名要拦的位置：字符串字面量豁免不能把它一起放掉。
    await assert.rejects(() => fixture.run([
      'diff --git a/test/x.test.js b/test/x.test.js',
      '--- a/test/x.test.js',
      '+++ b/test/x.test.js',
      '@@ -1 +1,2 @@',
      "+test('S1 returns the slice', () => {})",
      '+const value = 1'
    ].join('\n')), /patch 新增行包含切片信息/)
    // 注释同样照旧拦下。
    await assert.rejects(() => fixture.run([
      'diff --git a/test/x.test.js b/test/x.test.js',
      '--- a/test/x.test.js',
      '+++ b/test/x.test.js',
      '@@ -1 +1,2 @@',
      '+  // S1 的 fixture 说明',
      '+  const value = 1'
    ].join('\n')), /patch 新增行包含切片信息/)
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('slice-leak gate reads quoted file headers and keeps the next file gated', async () => {
  const fixture = await gateFixture('slice-quoted-path-')
  try {
    // 引号路径（core.quotePath）解析不出来时若沿用上一个文件，这条生产行会被当成测试行放行。
    await assert.rejects(() => fixture.run([
      'diff --git a/test/x.test.js b/test/x.test.js',
      '--- a/test/x.test.js',
      '+++ b/test/x.test.js',
      '@@ -1 +1,2 @@',
      "+  const fixture = 'S1'",
      'diff --git "a/lib/项目.js" "b/lib/项目.js"',
      '--- "a/lib/项目.js"',
      '+++ "b/lib/项目.js"',
      '@@ -1 +1,2 @@',
      "+const label = 'S1'",
      '+const value = 1'
    ].join('\n')), /patch 新增行包含切片信息/)
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('slice-leak gate keeps CRLF patches readable', async () => {
  const fixture = await gateFixture('slice-crlf-')
  try {
    // Windows 上 `git diff > x.patch` 写出的是 CRLF，行尾的 CR 不能让文件头解析失败。
    await assert.rejects(() => fixture.run([
      'diff --git a/test/x.test.js b/test/x.test.js',
      '--- a/test/x.test.js',
      '+++ b/test/x.test.js',
      '@@ -1 +1,2 @@',
      "+  t.equal(result.sliceId, 'S1')",
      '+  t.equal(result.ok, true)'
    ].join('\r\n'), /engine must not start/))
    // 生产文件的 CRLF 行同样要拦，证明上面放行是因为测试文件，不是因为整份没扫。
    await assert.rejects(() => fixture.run([
      'diff --git a/lib/x.js b/lib/x.js',
      '--- a/lib/x.js',
      '+++ b/lib/x.js',
      '@@ -1 +1,2 @@',
      "+const fallback = 'S1'",
      '+const value = 1'
    ].join('\r\n')), /patch 新增行包含切片信息/)
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('slice-leak gate treats a hunk line shaped like a file header as content', async () => {
  const fixture = await gateFixture('slice-hunk-header-')
  try {
    // hunk 里的新增行内容 `++ b/test/...` 渲染成 `+++ b/test/...`，不能被当成文件头切走后续行。
    await assert.rejects(() => fixture.run([
      'diff --git a/lib/x.js b/lib/x.js',
      '--- a/lib/x.js',
      '+++ b/lib/x.js',
      '@@ -1 +1,3 @@',
      '+++ b/test/fake.test.js',
      "+const label = 'S1'"
    ].join('\n')), /patch 新增行包含切片信息/)
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('slice-leak gate recognises test directories and test file names outside the root', async () => {
  const fixture = await gateFixture('slice-test-layouts-')
  try {
    const fixtureLine = "+  assert.equal(result.sliceId, 'S1')"
    for (const path of ['Assets/Tests/PlayMode/Foo.cs', 'Source/App/Tests/Bar.cpp', '__tests__/a.js', 'src/a.test.js', 'src/a_test.js']) {
      await assert.rejects(() => fixture.run([
        'diff --git a/' + path + ' b/' + path,
        '--- a/' + path,
        '+++ b/' + path,
        '@@ -1 +1,2 @@',
        fixtureLine,
        '+  const value = 1'
      ].join('\n')), /engine must not start/)
    }
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('incremental review still applies the slice-leak gate to the delta', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slice-delta-leak-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    await mkdir(join(outDir, 'reviews'), { recursive: true })
    await writeFile(planFile, JSON.stringify(PLAN))
    await writeFile(docPath, '# 薄文档')
    await writeFile(patchPath, 'diff --git a/lib/x.js b/lib/x.js\n')
    await writeFile(join(outDir, 'reviews', 'S1-review-r1.json'), JSON.stringify({
      round: 1, sliceId: 'S1',
      codeReview: { verdict: 'revise', findings: [{ severity: 'red', file: 'lib/x.js', line: '1', issue: 'i', fix: 'f', evidence: 'e' }], standardPath: 'x' }
    }))
    const deltaPath = join(outDir, 'S1-fix-r1.patch')
    await writeFile(deltaPath, [
      'diff --git a/lib/x.js b/lib/x.js',
      '--- a/lib/x.js',
      '+++ b/lib/x.js',
      '@@ -1 +1,2 @@',
      '+// S1: 本片修复',
      '+const value = 1'
    ].join('\n'))
    const tool = toolWith({})
    await assert.rejects(
      () => tool.execute({
        mode: 'review', planFile, sliceId: 'S1', round: 2, userFeedback: 'u',
        reviewScope: 'incremental',
        patchPath, docPath, outDir,
        impl: {
          sliceId: 'S1', patchPath, docPath, verifyResult: 'exit 0',
          filesChanged: 'lib/x.js', fixDeltaPath: deltaPath
        },
        preflight: 'exit 0', renderReview: true, ...CONTEXT, outDir
      }, EXEC),
      /patch 新增行包含切片信息/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('review accepts a clean patch without slice metadata', async () => {  const dir = await mkdtemp(join(tmpdir(), 'slice-clean-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(PLAN))
    await writeFile(docPath, '# 薄文档')
    await writeFile(patchPath, [
      'diff --git a/lib/x.js b/lib/x.js',
      '--- a/lib/x.js',
      '+++ b/lib/x.js',
      '@@ -1 +1,2 @@',
      '+// 缓存未命中时回源',
      '+const value = 1'
    ].join('\n'))
    const tool = toolWith({})
    // 走到 engine 前说明 leak gate 已通过；engine 抛错是可接受的边界。
    await assert.rejects(
      () => tool.execute({
        mode: 'review', planFile, sliceId: 'S1', round: 1, userFeedback: '',
        patchPath, docPath, outDir,
        impl: { sliceId: 'S1', patchPath, docPath, verifyResult: 'exit 0' },
        preflight: 'exit 0', renderReview: true, ...CONTEXT, outDir
      }, EXEC),
      /engine must not start/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('codeDesign reads the external result file before starting the workflow', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slice-code-design-'))
  try {
    const outDir = dir
    const externalDir = join(outDir, 'external')
    await mkdir(externalDir, { recursive: true })
    const resultPath = join(externalDir, 'designer-1.json')
    const plan = {
      summary: 's', interfaceContract: 'c',
      slices: [{ id: 'S1', title: 'T1', scope: 'x', acceptance: 'a', research: { symbols: [], files: [], forbidden: [], verify: [] } }]
    }
    await writeFile(resultPath, JSON.stringify(plan))
    const tool = toolWith({})
    await assert.rejects(
      () => tool.execute({
        mode: 'design', requirement: 'r', discussionDigest: 'd',
        codeDesign: { resultPath }, ...CONTEXT, outDir
      }, EXEC),
      /engine must not start/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('renderReview marks the task book external and omits payload-write instructions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slice-external-review-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(PLAN))
    await writeFile(docPath, '# 薄文档')
    await writeFile(patchPath, 'diff --git a/lib/x.js b/lib/x.js\n--- a/lib/x.js\n+++ b/lib/x.js\n@@ -1 +1,2 @@\n+const value = 1\n')
    const tool = toolWith({ externalAgents: { reviewer: { enabled: true, cli: 'claude', model: '' } } })
    await assert.rejects(
      () => tool.execute({
        mode: 'review', planFile, sliceId: 'S1', round: 1, userFeedback: '',
        patchPath, docPath, outDir,
        impl: { sliceId: 'S1', patchPath, docPath, verifyResult: 'exit 0' },
        preflight: 'exit 0', renderReview: true, ...CONTEXT, outDir
      }, EXEC),
      /engine must not start/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
