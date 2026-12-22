/**
 * Host-derived, read-tool-readable frozen review materials for formal whole-slice strong reviews.
 *
 * The bare Git snapshot of a candidate is not directly readable with the DSH `read` tool, so a real
 * Reviewer cannot open the frozen base side. Before a formal controlled whole-slice review task book is
 * published, this module derives from the frozen candidate exactly what a strong review must read
 * (`strongReviewRequiredReadsOf` / `strongReviewRequiredOriginalsOf` plus the verified ledger originals),
 * copies the frozen bytes into a host-derived, non-symlinked directory inside the module, and returns
 * a manifest plus task-book lines naming those material paths and digests. It never writes into the
 * user's source work tree, never follows a symlink or `..` from an original path, and refuses the whole
 * issue (so no task book is published) when any required item cannot be verified.
 *
 * The same plan is recomputed by live-evidence for a review attempt: the expected material path and the
 * frozen bytes of each required item are bound to the current candidate, check, part and round, so a
 * read of another path, another round or a same-hash bystander file is never accepted as the target.
 *
 * @module dsh-slice-pipeline/slice-module/live-review-materials
 */

import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { decodedPatchSectionsOf } from '../review-package.js'
import { diffCommits, snapshotDir } from './snapshot-git.js'
import { orderPatch } from './patch-order.js'
import { runGit } from './git.js'
import { toSlash } from './fs-utils.js'
import { strongReviewRequiredOriginalsOf, strongReviewRequiredReadsOf } from './strong-review.js'
import { originalArchivePathOf, reverifyOriginalEvidence } from './delivery-evidence-v2.js'

const SNAPSHOT_READ_CONFIG = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', 'core.quotepath=false',
  '-c', 'core.whitespace=cr-at-eol',
  '-c', 'core.fsmonitor=false'
]

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function safeDirPart(value, fallback) {
  const text = textOf(value).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+|\.+$/g, '').slice(0, 80)
  return text === '' ? fallback : text
}

/** Path segments of one repository-relative path, or null when it could escape its root. */
export function materialPathSegmentsOf(relativePath) {
  const text = toSlash(String(relativePath ?? '')).trim()
  if (text === '' || text.startsWith('/') || /^[A-Za-z]:/.test(text)) return null
  const parts = text.split('/').filter((part) => part !== '')
  if (parts.length === 0) return null
  for (const part of parts) {
    if (part === '.' || part === '..' || part.includes('\0') || part.includes(':')) return null
  }
  return parts
}

/**
 * The host-derived directory of one formal review round's frozen materials. It lives inside the
 * module's own Slice directory (never in the user's source work tree) and is bound to candidate,
 * check, part and round so a read from another round can never be matched to this one.
 * @param options - `{ moduleDir, sliceId, candidateId, checkN, partId, round }`
 * @returns absolute path
 */
export function reviewMaterialRootOf({ moduleDir, sliceId, candidateId, checkN, partId, round }) {
  return join(
    moduleDir,
    safeDirPart(sliceId, 'slice'),
    'review-reads',
    `${safeDirPart(candidateId, 'candidate')}-c${Number.isInteger(checkN) ? checkN : 0}-${safeDirPart(partId, 'part')}-R${Number.isInteger(round) ? round : 0}`
  )
}

/** The material file path of one required source/deletion/type-change read. */
function sourceMaterialPathOf({ root, kind, side, path }) {
  const segments = materialPathSegmentsOf(path)
  if (segments === null) return null
  const folder = kind === 'deletion-without-text'
    ? 'base/deletions'
    : (kind === 'type-change' ? 'candidate/type-changes' : (side === 'base' ? 'base/sources' : 'candidate/sources'))
  return join(root, ...folder.split('/'), ...segments)
}

function originalMaterialNameOf(index, path) {
  const base = basename(toSlash(String(path ?? ''))).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'original'
  return `${String(index + 1).padStart(3, '0')}-${base}`
}

/** Raw bytes of one frozen blob from the bare snapshot repository, or null. */
export async function readSnapshotBlobOf(gitDir, commit, path) {
  const segments = materialPathSegmentsOf(path)
  if (segments === null) return null
  const tree = await runGit([
    ...SNAPSHOT_READ_CONFIG,
    `--git-dir=${toSlash(gitDir)}`,
    'ls-tree', commit, '--', segments.join('/')
  ], { allowExitCodes: [0, 1, 128] }).catch(() => null)
  if (tree === null || tree.code !== 0) return null
  const line = String(tree.stdout ?? '').split(/\r?\n/).find((item) => item.trim() !== '')
  if (line === undefined) return null
  const mode = line.trim().split(/\s+/)[0]
  // Only a regular file is a source read; a symlink (120000) or submodule (160000) is refused.
  if (!/^100(644|755)$/.test(mode)) return null
  const outcome = await runGit([
    ...SNAPSHOT_READ_CONFIG,
    `--git-dir=${toSlash(gitDir)}`,
    'cat-file', 'blob', `${commit}:${segments.join('/')}`
  ], { encoding: 'buffer', allowExitCodes: [0, 1, 128] })
  if (outcome.code !== 0) return null
  return Buffer.isBuffer(outcome.stdout) ? outcome.stdout : Buffer.from(String(outcome.stdout ?? ''), 'utf8')
}

/**
 * Check every component between the module root and one host-derived path is a real directory, never
 * a symlink. Missing components are allowed (they are created later).
 * @returns `{ ok, problem }`
 */
async function directoryChainProblemOf(root, target) {
  let realRoot
  try {
    realRoot = await realpath(root)
  } catch {
    return { ok: false, problem: `模块目录读不到：${root}` }
  }
  const rel = relative(realRoot, target)
  if (rel === '' || rel.startsWith('..') || rel.includes(`..${sep}`) || isAbsolutePath(rel)) {
    return { ok: false, problem: '派生的材料路径逃出了模块目录' }
  }
  let current = realRoot
  for (const part of rel.split(sep)) {
    current = join(current, part)
    let info = null
    try {
      info = await lstat(current)
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, problem: '' }
      return { ok: false, problem: `材料路径读不到：${current}` }
    }
    if (info.isSymbolicLink()) return { ok: false, problem: `材料路径经过链接：${current}` }
    if (!info.isDirectory()) return { ok: false, problem: `材料路径不是目录：${current}` }
  }
  return { ok: true, problem: '' }
}

/**
 * Build the frozen-material plan of one formal whole-slice review round.
 *
 * With `publish:true` the verified bytes are written into the host-derived material directory (atomic
 * file replace inside it) and an `index.json` is written. With `publish:false` nothing is written: the
 * returned items still carry the frozen bytes and the host-derived `materialPath`, which live-evidence
 * uses as the exact expected path + bytes for real `read` results.
 * @param options - `{ moduleDir, module, slice, partId, round, check, publish }`; `check` is the check n
 * @returns `{ ok, problems, root, sources, originals, createdRoot }`
 */
export async function buildReviewMaterials({
  moduleDir, module = null, slice = null, partId = '', round = null, check = null, publish = false
} = {}) {
  const problems = []
  const dir = textOf(moduleDir)
  if (dir === '') return { ok: false, problems: ['缺少模块目录，不能准备强审冻结材料'], root: '', sources: [], originals: [], createdRoot: false }
  const candidate = isPlainObject(slice?.deliveryV2?.candidate) ? slice.deliveryV2.candidate : null
  const candidateId = textOf(candidate?.candidateId)
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const checkEntry = Number.isInteger(check)
    ? (checks.find((entry) => isPlainObject(entry) && entry.n === check) ?? null)
    : null
  if (candidate === null || candidateId === '') {
    problems.push('当前没有冻结候选（candidateId 缺失）：不能准备强审原文材料')
  }
  if (checkEntry === null) problems.push(`找不到本轮冻结检查（n=${String(check)}）：不能准备强审原文材料`)
  if (problems.length > 0) return { ok: false, problems, root: '', sources: [], originals: [], createdRoot: false }

  const root = reviewMaterialRootOf({ moduleDir: dir, sliceId: slice?.id, candidateId, checkN: checkEntry.n, partId, round })
  const chain = await directoryChainProblemOf(dir, root)
  if (!chain.ok) problems.push(chain.problem)

  const gitDir = snapshotDir(dir, slice?.workspace)
  const baseCommit = textOf(slice?.snapshots?.base)
  const candidateCommit = textOf(checkEntry?.commit)
  const sources = []
  if (baseCommit === '' || candidateCommit === '') {
    problems.push('缺少冻结基线或候选提交：不能从冻结快照生成强审原文')
  } else {
    let sections = []
    try {
      const raw = await diffCommits(gitDir, baseCommit, candidateCommit, { functionContext: true })
      sections = decodedPatchSectionsOf(orderPatch(raw).text).sections
    } catch (error) {
      problems.push(`冻结整片补丁读不出来：${String(error?.message ?? error)}`)
    }
    for (const required of strongReviewRequiredReadsOf(sections)) {
      const commit = required.side === 'base' || required.kind === 'deletion-without-text'
        ? baseCommit
        : (required.side === 'candidate' || required.kind === 'type-change' ? candidateCommit : '')
      if (commit === '') continue
      const materialPath = sourceMaterialPathOf({ root, ...required })
      if (materialPath === null) {
        problems.push(`必需源码路径「${required.path}」不是安全的相对路径：不能生成可读原文`)
        continue
      }
      let bytes = null
      try {
        bytes = await readSnapshotBlobOf(gitDir, commit, required.path)
      } catch {
        bytes = null
      }
      if (bytes === null) {
        problems.push(`冻结候选的必需读取 ${required.kind}${required.side === '' ? '' : `（${required.side} 侧）`}「${required.path}」在冻结快照里没有可读的普通文件字节`)
        continue
      }
      sources.push({
        kind: required.kind,
        side: required.side,
        path: required.path,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        bytes,
        materialPath
      })
    }
  }

  const policy = isPlainObject(slice?.deliveryV2?.policy) ? slice.deliveryV2.policy : null
  const originals = []
  const addOriginal = ({ role, path, aliases, sha256, bytes, sourceKind }) => {
    const digest = textOf(sha256).toLowerCase()
    if (textOf(path) === '') return
    if (!/^[0-9a-f]{64}$/.test(digest)) { problems.push(`必需原件「${path}」缺少可核的冻结摘要`); return }
    const actual = createHash('sha256').update(bytes).digest('hex')
    if (actual !== digest) { problems.push(`必需原件「${path}」的字节与冻结摘要不一致`); return }
    const materialPath = join(root, 'originals', originalMaterialNameOf(originals.length, path))
    originals.push({
      kind: 'original',
      role: textOf(role),
      path: textOf(path),
      altPaths: [...new Set((Array.isArray(aliases) ? aliases : []).map(textOf).filter((item) => item !== '' && item !== textOf(path)))],
      sha256: digest,
      bytes,
      materialPath,
      sourceKind
    })
  }

  // Ledger originals first (same order as the strong-review binding), then the policy's declared ones.
  const requiredCategories = (Array.isArray(policy?.requirements?.evidence) ? policy.requirements.evidence : [])
    .map(textOf).filter((value) => value.startsWith('external:'))
  const policyId = textOf(policy?.policyId)
  const checkN = Number.isInteger(checkEntry.n) ? checkEntry.n : null
  const ledgerEntries = (Array.isArray(slice?.deliveryV2?.evidence) ? slice.deliveryV2.evidence : [])
    .filter((entry) => isPlainObject(entry)
      && Array.isArray(entry.originals) && entry.originals.length > 0
      && textOf(entry.candidateId) === candidateId
      && policyId !== '' && textOf(entry.policyId) === policyId
      && (checkN === null || entry.check === checkN)
      && (requiredCategories.includes(textOf(entry.requirement))
        || requiredCategories.includes(`external:${textOf(entry.kind)}:${textOf(entry.name)}`)))
  for (const entry of ledgerEntries) {
    let reverified = null
    try {
      reverified = await reverifyOriginalEvidence({ moduleDir: dir, sliceId: slice.id, entry })
    } catch {
      reverified = null
    }
    if (reverified === null || reverified.ok !== true) {
      problems.push(`必需受控原件「${textOf(entry.requirement)}」复核没有通过：${reverified === null ? '没有结果' : reverified.problems.join('；')}`)
      continue
    }
    for (const file of reverified.files) {
      const bytes = file.archiveBuffer ?? file.buffer
      if (!Buffer.isBuffer(bytes)) {
        problems.push(`必需受控原件「${textOf(file.relative)}」没有已核的归档字节`)
        continue
      }
      const archiveAbs = originalArchivePathOf({ moduleDir: dir, sliceId: slice.id, file })
      const archiveRel = textOf(file.archive) || (archiveAbs === '' ? '' : toSlash(relative(dir, archiveAbs)))
      addOriginal({
        role: `${textOf(entry.requirement)}:${textOf(file.role)}`,
        path: archiveRel,
        aliases: [archiveAbs, textOf(file.relative)],
        sha256: textOf(file.sha256).toLowerCase(),
        bytes,
        sourceKind: 'ledger'
      })
    }
  }
  for (const original of strongReviewRequiredOriginalsOf(policy)) {
    const target = isAbsolutePath(original.path) ? original.path : join(dir, original.path)
    let bytes = null
    try {
      const realDir = await realpath(dir)
      const info = await lstat(target)
      if (info.isSymbolicLink() || !info.isFile()) {
        problems.push(`必需原件「${original.path}」不是普通文件（链接或目录不算）`)
      } else {
        const realTarget = await realpath(target)
        if (realTarget !== realDir && !realTarget.startsWith(realDir + sep)) {
          problems.push(`必需原件「${original.path}」逃出了模块目录：不能生成可读副本`)
        } else {
          bytes = await readFile(realTarget)
        }
      }
    } catch {
      problems.push(`必需原件「${original.path}」读不到：不能生成可读副本`)
    }
    if (bytes === null) continue
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (original.sha256 !== '' && original.sha256 !== digest) {
      problems.push(`必需原件「${original.path}」现在的字节和冻结指纹对不上`)
      continue
    }
    addOriginal({
      role: original.role,
      path: original.path,
      aliases: target === original.path ? [] : [target],
      sha256: digest,
      bytes,
      sourceKind: 'policy'
    })
  }

  if (problems.length > 0) return { ok: false, problems, root, sources, originals, createdRoot: false }

  let createdRoot = false
  if (publish) {
    const temporaries = []
    try {
      let existed = true
      try {
        const info = await lstat(root)
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('材料目录不是普通目录')
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        existed = false
      }
      if (!existed) createdRoot = true
      // Even an empty change set (no source/deletion/type-change reads and no declared originals) writes
      // an index.json, so the root must exist and the whole path must still be a real directory chain.
      await mkdir(root, { recursive: true })
      const rootChain = await directoryChainProblemOf(dir, root)
      if (!rootChain.ok) throw new Error(rootChain.problem)
      const indexPath = join(root, 'index.json')
      // The index is a regular file, never a symlink; validate it before touching other material
      // files so a pre-existing link/directory fails without adding anything to that directory.
      try {
        const info = await lstat(indexPath)
        if (info.isSymbolicLink() || !info.isFile()) throw new Error('index.json 不是普通文件（链接或目录不算）')
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      const files = [
        ...sources.map((item) => ({ path: item.materialPath, bytes: item.bytes })),
        ...originals.map((item) => ({ path: item.materialPath, bytes: item.bytes }))
      ]
      for (const file of files) {
        await mkdir(dirname(file.path), { recursive: true })
        const chainCheck = await directoryChainProblemOf(dir, dirname(file.path))
        if (!chainCheck.ok) throw new Error(chainCheck.problem)
        const temporary = `${file.path}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`
        temporaries.push(temporary)
        await writeFile(temporary, file.bytes)
        await rename(temporary, file.path)
        temporaries.splice(temporaries.indexOf(temporary), 1)
      }
      const index = {
        schema: 1,
        candidateId,
        check: checkEntry.n,
        partId: textOf(partId),
        round: Number.isInteger(round) ? round : null,
        sources: sources.map((item) => ({ kind: item.kind, side: item.side, path: item.path, sha256: item.sha256, bytes: item.bytes.length, materialPath: toSlash(relative(root, item.materialPath)) })),
        originals: originals.map((item) => ({ role: item.role, path: item.path, altPaths: item.altPaths, sha256: item.sha256, bytes: item.bytes.length, materialPath: toSlash(relative(root, item.materialPath)) }))
      }
      // Replace the index atomically from a temporary file created in the same directory so an
      // interrupted write cannot leave a half-written index.
      const indexTemporary = join(root, `.index.json.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`)
      temporaries.push(indexTemporary)
      await writeFile(indexTemporary, JSON.stringify(index, null, 2), 'utf8')
      await rename(indexTemporary, indexPath)
      temporaries.splice(temporaries.indexOf(indexTemporary), 1)
    } catch (error) {
      for (const temporary of temporaries) {
        try { await rm(temporary, { force: true }) } catch { /* best effort temporary cleanup */ }
      }
      if (createdRoot) {
        try { await rm(root, { recursive: true, force: true }) } catch { /* best effort cleanup */ }
      }
      return { ok: false, problems: [`写入强审冻结材料失败：${String(error?.message ?? error)}`], root, sources, originals, createdRoot: false }
    }
  }
  return { ok: true, problems: [], root, sources, originals, createdRoot }
}

/**
 * Task-book lines that hand the frozen materials to the Reviewer. They are inserted into the built-in
 * controlled whole-slice prompt only; external prompts never receive them.
 * @param materials - a successful `buildReviewMaterials` result
 * @returns Markdown lines (empty when there is nothing to hand over)
 */
export function reviewMaterialLinesOf(materials) {
  if (!isPlainObject(materials) || materials.ok !== true) return []
  const sources = Array.isArray(materials.sources) ? materials.sources : []
  const originals = Array.isArray(materials.originals) ? materials.originals : []
  if (sources.length === 0 && originals.length === 0) return []
  const lines = [
    '## 4.2 整片强审冻结原文与必需原件（必读）',
    '',
    '本轮是受控整片强审。工作区、裸快照和材料包都不是下列冻结读件的替代；下面的只读副本由宿主从当前冻结候选/已核原件派生，位于模块自己的材料目录（不是用户源工作树，不要修改）：',
    ''
  ]
  for (const item of sources) {
    const sideText = item.kind === 'deletion-without-text'
      ? '纯删除（无文本 hunk）'
      : (item.kind === 'type-change' ? '类型变更' : (item.side === 'base' ? '改前（base）' : '改后（candidate）'))
    lines.push(`- ${sideText}原文 \`${item.path}\`（sha256 \`${item.sha256}\`，${item.bytes.length} 字节）：\`${item.materialPath}\``)
  }
  for (const item of originals) {
    lines.push(`- 必需原件${item.role === '' ? '' : `（${item.role}）`} \`${item.path}\`（sha256 \`${item.sha256}\`，${item.bytes.length} 字节）：\`${item.materialPath}\``)
  }
  lines.push(
    '',
    '必须用 `read` 工具逐个完整读取上面每个绝对路径（不要只读工作区同名文件、材料包、旧轮次或另拷的同哈希旁文件）。强审核对只认本轮 Reviewer 子会话对这些宿主派生路径的真实成功读取：文件内容必须与冻结字节逐行一致，只读改后一侧、漏读、截断或读其他路径都不算读过；任务书本身、材料包正文与审查自述都不能代替这些读取。',
    ''
  )
  return lines
}

/**
 * Insert the material section into a rendered built-in Reviewer prompt before the forbidden-id section.
 * The task-book fingerprint is computed later over these exact bytes, so package, materials and the
 * signed book stay on the same frozen round.
 * @param prompt - rendered prompt text
 * @param materials - a successful `buildReviewMaterials` result or null
 * @returns prompt text
 */
export function withReviewMaterialLines(prompt, materials) {
  const lines = reviewMaterialLinesOf(materials)
  if (lines.length === 0) return prompt
  const text = String(prompt ?? '')
  const marker = '\n## 5. 代码里禁止出现的编号'
  const index = text.indexOf(marker)
  const section = lines.join('\n')
  if (index >= 0) return `${text.slice(0, index)}\n${section}${text.slice(index)}`
  const resultMarker = '\n## 6. 结果写到哪里'
  const resultIndex = text.indexOf(resultMarker)
  if (resultIndex >= 0) return `${text.slice(0, resultIndex)}\n${section}${text.slice(resultIndex)}`
  return `${text}\n\n${section}\n`
}
