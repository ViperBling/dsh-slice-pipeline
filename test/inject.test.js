import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import {
  CODE_PROFILE_CONFLICT_NOTICE, CODE_PROFILE_MIGRATION_NOTICE, DEFAULT_CODE_PROFILES, MODULE_KEYS,
  MODULE_DEFS, readConfig
} from '../lib/config.js'
import { resolveModules, toSlash } from '../lib/paths.js'
import {
  PIPELINE_HEADING, MODULE_HEADING, renderConfigSummary, renderPipelineBlock, renderModuleBlock
} from '../lib/inject.js'
import { DESKTOP_CONFIG } from './helpers/fixtures.js'

const LONG_ROOT = path.join('C:\\Users\\someone\\.dsh\\profiles\\desktop\\node_modules\\.pnpm\\dsh-slice-pipeline@0.14.0\\node_modules', 'dsh-slice-pipeline')
const CJK_ROOT = path.join(os.tmpdir(), '张三 My Plugins', 'dsh-slice-pipeline')
const cfg = readConfig(DESKTOP_CONFIG)
const states = await resolveModules(cfg, { pluginRoot: LONG_ROOT, exists: async () => true })
const statesFor = (c, exists = async () => true, root = LONG_ROOT) => resolveModules(c, { pluginRoot: root, exists })
const legacyCfg = readConfig({ ...DESKTOP_CONFIG, reviewStandard: '# 规范\n正文' })
const legacyStates = await statesFor(legacyCfg)
const roleCfg = readConfig({ ...DESKTOP_CONFIG, modules: { review: { role: 'task' } } })
const roleStates = await statesFor(roleCfg)
const cjkStates = await statesFor(cfg, async () => true, CJK_ROOT)
const failedStates = await statesFor(cfg, async () => { throw new Error('probe failed') })
const missingGuide = await statesFor(cfg, async (p) => !toSlash(p).endsWith('docs/module/lead-guide.md'))
const at = (relative, root = LONG_ROOT) => toSlash(path.resolve(root, relative))
const MODULE_BLOCK_KEYS = ['review', 'diagrams']
const fallbackCfg = readConfig({ ...DESKTOP_CONFIG, aiOutRoot: 'D:/AIOut/modules' })
const fallbackStates = await statesFor(fallbackCfg)
const toolCfg = readConfig({ ...DESKTOP_CONFIG, subagentTools: { reviewer: 'subagent_reviewer' } })
const toolStates = await statesFor(toolCfg)

// Catches a wrong module-root rendering, lost safety instructions or an oversized injection.
test('pipeline block: heading, tool line, config summary, no-scan rule, ≤3,500 bytes on a long root', () => {
  const block = renderPipelineBlock(cfg, states, { pluginRoot: LONG_ROOT })
  assert.ok(block.startsWith('\n\n' + PIPELINE_HEADING))
  assert.ok(block.includes('- 工具 slice_module：未注册（原因：not attempted）。'))
  assert.ok(block.includes('- 模块根目录：未设置；模块默认在项目里 `<仓库顶层>/AIOut/<模块名>`'))
  assert.equal(block.includes('调用时要传 moduleDir 绝对路径'), false, 'the old "pass an absolute moduleDir" wording is gone')
  assert.ok(block.includes('- Lead 流程说明：`' + at('docs/module/lead-guide.md') + '`'))
  assert.ok(block.includes('- 动作参考：`' + at('docs/module/actions.md') + '`'))
  assert.equal(block.includes('（缺失）'), false)
  assert.ok(block.includes('- 文档索引：`' + at('docs/INDEX.md') + '`'))
  assert.ok(block.includes('- 只按上述绝对路径读取；读不到时报告该路径，禁止 find / 或扫描盘符。'))
  assert.ok(block.includes('- 原生团队：用户说「使用双 Lead」时，切片前用已配置的 task 低成本路由/档位派一级可续聊执行 Lead 只读勘察、起草阶段大纲'))
  assert.ok(block.includes('开片复用同一成员并用 `host-operation` 的 `start-confirmation`（`sliceId` + `executorName`）绑定'))
  assert.ok(block.includes('设计确认、验收、变更范围与重大风险回技术根'))
  assert.equal(block.includes('```json'), false)
  assert.ok(Buffer.byteLength(block) <= 3500, String(Buffer.byteLength(block)))
})

// A configured aiOutRoot is a fallback: the project-local default must stay visible next to it.
test('config summary shows the project-local default next to a configured fallback root', () => {
  const summary = renderConfigSummary(fallbackCfg).join('\n')
  assert.ok(summary.includes('- 模块根目录：`D:/AIOut/modules`（调用时传 module 模块名即可）'))
  assert.ok(summary.includes('模块默认在项目里 `<仓库顶层>/AIOut/<模块名>`（传 module + projectRoot；init 可省略 projectRoot）'))
  assert.ok(summary.includes('这一项只作非仓库或跨仓模块的备用'))
  const block = renderPipelineBlock(fallbackCfg, fallbackStates, { pluginRoot: LONG_ROOT })
  assert.ok(Buffer.byteLength(block) <= 3500, String(Buffer.byteLength(block)))
})

// Catches missing or reordered summary lines when a setting is added.
test('config summary lists every user-editable setting', () => {
  const lines = renderConfigSummary(cfg)
  assert.equal(lines.length, 11)
  assert.deepEqual(lines.map((line) => line.split('：')[0]), [
    '- 模块根目录', '- 角色模型', '- 审查分档', '- 流程模式', '- 侧重与代码标准', '- 每个 Slice 的预算',
    '- 快照库提醒', '- P4 代码文件扩展名', '- 用语检查词表', '- 外部 Agent', '- 催促提醒'
  ])
  const summary = lines.join('\n')
  assert.ok(summary.includes('designer → paper-openai/gpt-6.1-sol（推理档位：模型默认）'))
  assert.ok(summary.includes('task → deepseek-official/deepseek-v4.1-flash（推理档位：模型默认）'))
  assert.ok(summary.includes('reviewer → paper-anthropic/claude-opus-5-5（推理档位：模型默认）'))
  assert.ok(summary.includes('- 审查分档：high → reviewer 角色 · max；standard → reviewer 角色 · reviewer 角色档位；light → reviewer 角色 · medium'))
  // The Lead has to know a new module starts on the shipped mode unless `init` says otherwise, and how
  // deep the Designer runs for each designed mode; `init` overrides the default per module.
  assert.ok(summary.includes('- 流程模式：默认 auto（init 可指定 A1/A2/B/C）；'
    + '设计推理档位：A2 medium · B high · C xhigh（auto 的设计一次按 B 档）'), summary)
  // One line carries both halves: the old `focusRules` count and its "first match wins" wording are
  // gone, so nothing in the summary contradicts the `codeProfiles` rules that actually decide.
  assert.ok(summary.includes('- 侧重与代码标准：侧重文件目录 未设置；'
    + 'C 族 → cpp.md；C# → csharp.md；Shader → shader.md（路径规则先于扩展名规则；共 '
    + DEFAULT_CODE_PROFILES.length + ' 条 codeProfiles 规则）'), summary)
  assert.equal(summary.includes('第一条命中生效'), false)
  assert.ok(summary.includes('- 每个 Slice 的预算：最多修 2 轮、最多派发 10 次'))
  assert.ok(summary.includes('- 快照库提醒：超过 500 MB'))
  assert.ok(summary.includes('- P4 代码文件扩展名：.cs .shader .hlsl .cginc .compute .asmdef .asmref'))
  assert.ok(summary.includes('- 用语检查词表：20 个词'))
  assert.ok(summary.includes('- 外部 Agent：designer 关（claude）、reviewer 关（claude）（关着就走内置子智能体）'))
  assert.ok(summary.includes('- 催促提醒：20 分钟'))
  // The reminder is a mechanism now, not only a sentence: the block names the at-a-time reminder, the
  // cancellation on receipt and the passive banner that stays as the fallback.
  assert.ok(summary.includes('内置派发超时会通过宿主 `schedule` 到点主动提醒并收件取消'), summary)
  assert.ok(summary.includes('无服务或安排失败时退回 ⏰ 被动横幅与 `overdue` 字段'), summary)
})

test('config summary reflects edited settings', () => {
  const custom = readConfig({
    ...DESKTOP_CONFIG,
    aiOutRoot: '',
    reviewTiers: { high: { route: 'p/m', effort: 'low' }, light: { effort: '' } },
    defaultWorkflow: 'A2',
    designerEfforts: { A2: 'low', B: '', C: 'max' },
    focusDir: 'D:/focus',
    focusRules: ['**/*.lua => engine-runtime'],
    budget: { fixRounds: 0, dispatches: 1 },
    snapshotWarnMB: 0,
    p4CodeExtensions: ['.lua'],
    plainWords: ['黑话', '兜底'],
    convergenceReminderMinutes: 0,
    reasoningEfforts: { reviewer: 'high' },
    externalAgents: { designer: { enabled: true } }
  })
  const summary = renderConfigSummary(custom).join('\n')
  assert.ok(summary.includes('- 模块根目录：未设置；模块默认在项目里 `<仓库顶层>/AIOut/<模块名>`'))
  assert.ok(summary.includes('aiOutRoot 只在模块不在任何仓库里时才填'))
  assert.equal(summary.includes('调用时要传 moduleDir 绝对路径'), false)
  assert.ok(summary.includes('reviewer → paper-anthropic/claude-opus-5-5（推理档位：high）'))
  assert.ok(summary.includes('high → p/m · low'))
  assert.ok(summary.includes('light → reviewer 角色 · reviewer 角色档位'))
  // The edited default mode and depths show up; an empty effort reads as the model default.
  assert.ok(summary.includes('- 流程模式：默认 A2（init 可指定 A1/A2/B/C）；'
    + '设计推理档位：A2 low · B 模型默认 · C max（auto 的设计一次按 B 档）'), summary)
  assert.ok(summary.includes('- 侧重与代码标准：侧重文件目录 D:/focus；'), summary)
  // A custom `focusRules` line is bridged into the same rules, so the languages of the bridge are named.
  assert.ok(summary.includes('C 族 → cpp.md；C# → csharp.md；Shader → shader.md'), summary)
  assert.ok(summary.includes('- 每个 Slice 的预算：最多修 0 轮、最多派发 1 次'))
  assert.ok(summary.includes('- 快照库提醒：不提醒'))
  assert.ok(summary.includes('- P4 代码文件扩展名：.lua'))
  assert.ok(summary.includes('- 用语检查词表：2 个词'))
  assert.ok(summary.includes('- 外部 Agent：designer 开（claude）、reviewer 关（claude）（开着的那一步走本机 CLI，结果由插件收件）'))
  assert.ok(summary.includes('- 催促提醒：关闭'))
  // Zero is the one setting that also stops the at-a-time reminder from being arranged.
  assert.ok(summary.includes('不安排到点提醒'), summary)
})

test('config summary names the CLI each external role is saved to', () => {
  const summary = renderConfigSummary(readConfig({
    externalAgents: {
      designer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon-high' },
      reviewer: { enabled: false, cli: 'claude' }
    }
  })).join('\n')
  assert.ok(summary.includes('- 外部 Agent：designer 开（antigravity）、reviewer 关（claude）（开着的那一步走本机 CLI，结果由插件收件）'))
  assert.equal(summary.includes('claude（claude）'), false)
})

test('config summary reports a malformed module root', () => {
  const summary = renderConfigSummary(readConfig({ aiOutRoot: 'relative/root' }))
  assert.ok(summary[0].includes('- 模块根目录：设置有误：必须是绝对路径或以 ~/ 开头'))
  assert.ok(summary[0].includes('模块默认在项目里 `<仓库顶层>/AIOut/<模块名>`'), 'the default stays visible while the setting is broken')
})

// Catches path-dropping used to meet budgets or accidental multiline prose.
test('module blocks stay within 15 lines and 1,500 bytes', () => {
  for (const k of MODULE_BLOCK_KEYS) {
    const b = renderModuleBlock(k, cfg, states, { pluginRoot: LONG_ROOT })
    assert.ok(b.startsWith('\n\n' + MODULE_HEADING), k)
    assert.ok(b.trim().split('\n').length <= 15, k)
    assert.ok(Buffer.byteLength(b) <= 1500, `${k}: ${Buffer.byteLength(b)}`)
    assert.ok(b.includes('- 模块：' + MODULE_DEFS[k].title + '（' + k + '）· 状态：ok'), k)
    for (const [docKey, doc] of Object.entries(MODULE_DEFS[k].docs)) {
      assert.ok(b.includes('- ' + doc.label + '：`' + states[k].docs[docKey] + '`'), k)
    }
    assert.ok(b.includes('- 文档索引：`' + at('docs/INDEX.md') + '`'), k)
    assert.ok(b.includes('读不到时报告该路径，禁止 find / 或扫描盘符。'), k)
    assert.equal(b.includes('相关模块'), false, k)
    assert.equal(b.includes('人工派发约定'), false, k)
  }
})

// Catches missing markers inferred from status instead of the missing-path array.
test('missing files are marked and warnings collapse into one line', () => {
  const block = renderModuleBlock('sliceModule', cfg, missingGuide, { pluginRoot: LONG_ROOT })
  assert.ok(block.includes('- Lead 流程说明：`' + at('docs/module/lead-guide.md') + '`（缺失）'))
  assert.ok(block.includes('- 动作参考：`' + at('docs/module/actions.md') + '`\n'))
  const b = renderModuleBlock('review', legacyCfg, legacyStates, { pluginRoot: LONG_ROOT })
  assert.equal(b.split('\n').filter((l) => l.startsWith('- 警告：')).length, 1)
  assert.ok(b.includes('- 警告：' + legacyStates.review.warnings.join('；')))
})

test('role line follows the module role', () => {
  const block = renderModuleBlock('review', roleCfg, roleStates, { pluginRoot: LONG_ROOT })
  assert.ok(block.includes('task → deepseek-official/deepseek-v4.1-flash'))
  assert.ok(block.includes('（仅派发子代理时使用，不切换当前会话模型）'))
})

// The mapped tool instance is what pins the child session model, so the block must name it.
test('role line names the mapped subagent tool instance', () => {
  const block = renderModuleBlock('review', toolCfg, toolStates, { pluginRoot: LONG_ROOT })
  assert.ok(block.includes('（仅派发子代理时使用，不切换当前会话模型）'))
  assert.ok(block.includes('（工具实例 subagent_reviewer）'))
})

// Without a mapping the Lead resolves `subagent_<role>` by convention and only falls back to a plain
// subagent when that instance does not exist; the injection layer has no tool table, so it says both.
test('role line names the convention instance and its plain-subagent fallback', () => {
  const block = renderModuleBlock('review', cfg, states, { pluginRoot: LONG_ROOT })
  assert.ok(block.includes('（仅派发子代理时使用，不切换当前会话模型）'))
  assert.ok(block.includes('（自动：subagent_reviewer，没有则回落普通 subagent）'))
  assert.equal(block.includes('（工具实例 '), false)
})

test('non-ASCII roots are injected verbatim', () => {
  assert.ok(renderModuleBlock('review', cfg, cjkStates, { pluginRoot: CJK_ROOT }).includes(toSlash(CJK_ROOT)))
  const pipeline = renderPipelineBlock(cfg, cjkStates, { pluginRoot: CJK_ROOT })
  assert.ok(pipeline.includes(at('docs/INDEX.md', CJK_ROOT)))
})

// R4: catches absent doc keys being interpolated or filled with invented paths.
test('resolution failures preserve docs and render unresolved placeholders without undefined', () => {
  for (const k of MODULE_BLOCK_KEYS) {
    assert.equal(failedStates[k].status, 'missingDoc')
    assert.deepEqual(failedStates[k].missing, [])
    const b = renderModuleBlock(k, cfg, failedStates, { pluginRoot: LONG_ROOT })
    assert.equal(b.includes('undefined'), false, k)
    for (const doc of Object.values(MODULE_DEFS[k].docs)) assert.ok(b.includes('- ' + doc.label + '：（未解析）'), k)
  }
  assert.equal(renderPipelineBlock(cfg, failedStates, { pluginRoot: LONG_ROOT }).includes('undefined'), false)
})

// Catches hidden warnings, dropped missing paths and stale enablement/roles.
test('module blocks reflect resolved fields without mutation', () => {
  const cfgBefore = JSON.stringify({ cfg, legacyCfg, roleCfg, legacyStates, roleStates })
  assert.ok(renderModuleBlock('review', roleCfg, roleStates, { pluginRoot: LONG_ROOT }).includes('task → deepseek-official/deepseek-v4.1-flash'))
  renderPipelineBlock(cfg, states, { pluginRoot: LONG_ROOT })
  assert.equal(JSON.stringify({ cfg, legacyCfg, roleCfg, legacyStates, roleStates }), cfgBefore)
})

test('pipeline warnings join every titled warning on one line', () => {
  const block = renderPipelineBlock(cfg, failedStates, { pluginRoot: LONG_ROOT })
  const warnings = block.split('\n').filter((l) => l.startsWith('- 警告：'))
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0], '- 警告：' + MODULE_KEYS.map((k) => MODULE_DEFS[k].title + '：路径解析失败：probe failed').join('；'))
  assert.equal(renderPipelineBlock(cfg, states, { pluginRoot: LONG_ROOT }).includes('- 警告：'), false)

  // The reminders about a setting that no longer rules reach the Lead the same way, because nothing else
  // in the plugin reads them and a session that never sees them keeps the old `focusRules`.
  const migrated = readConfig({ ...DESKTOP_CONFIG, focusRules: ['**/*.lua => engine-runtime'] })
  assert.ok(renderPipelineBlock(migrated, states, { pluginRoot: LONG_ROOT })
    .includes('- 警告：' + CODE_PROFILE_MIGRATION_NOTICE))
  const conflicted = readConfig({
    ...DESKTOP_CONFIG,
    focusRules: ['**/*.lua => engine-runtime'],
    codeProfiles: [{ glob: '**/*.shader', focus: 'shader', standard: 'shader' }]
  })
  assert.ok(renderPipelineBlock(conflicted, states, { pluginRoot: LONG_ROOT })
    .includes('- 警告：' + CODE_PROFILE_CONFLICT_NOTICE))
})

test('pipeline block reports the registered module tool', () => {
  const block = renderPipelineBlock(cfg, states, { pluginRoot: LONG_ROOT, toolStatus: { ok: true } })
  assert.ok(block.includes('- 工具 slice_module：已注册'))
  assert.equal(block.includes('未注册'), false)
})

test('pipeline block reports an unregistered tool and its reason', () => {
  const block = renderPipelineBlock(cfg, states, { pluginRoot: LONG_ROOT, toolStatus: { ok: false, reason: 'boom' } })
  assert.ok(block.includes('- 工具 slice_module：未注册（原因：boom）。'))
  assert.ok(block.includes('若刚升级插件请完整重启 Desktop / dsh-tui'))
  assert.equal(block.includes('已注册'), false)
})

test('pipeline block defaults missing tool status to not attempted', () => {
  const block = renderPipelineBlock(cfg, states, { pluginRoot: LONG_ROOT })
  assert.ok(block.includes('未注册（原因：not attempted）'))
})
