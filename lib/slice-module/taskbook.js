/**
 * Task books for the Designer and Tasker steps. A task book is a plain Markdown file holding the
 * whole prompt plus a short fingerprint, so the Lead only forwards a path and the fingerprint
 * instead of copying a long prompt through the conversation.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_CONVERGENCE_REMINDER_MINUTES, splitRoute } from '../config.js'
import {
  COMPACT_DESIGN_REQUIRED, OUTLINE_SLICE_REQUIRED,
  designBriefOf, externalDesignResultSchema, managedWorkflowOf, verificationCostLines
} from './design-brief.js'
import { BUILTIN_STANDARDS, STANDARD_KEYS, resolveProfiles } from './code-profiles.js'
import { assessDeliveryGuidance } from './delivery-guidance.js'
import { reviewTierLines } from './focus.js'
import { toSlash, writeTextAtomic } from './fs-utils.js'
import { leakExceptionsOf, usedIds } from './ids.js'
import { decisionIdTextOf, effectiveDecisionsOf, replacedDecisionsOf } from './module-doc.js'
import { DEFAULT_P4_CODE_EXTENSIONS } from './p4-rules.js'
import { skips as stageIsSkipped } from './workflow.js'
import { adviceFormatOf, latestRepairOf, repairLevelOf } from './convergence.js'
import { isWholeSlice } from './budget.js'
import {
  fixRequirementLines, hasRequirements, partCountOf, partIndexOf,
  requirementEvidenceFormatLines, requirementIdsOf, taskerRequirementLines
} from './requirements.js'
import { RECEIPT_REQUIRED_FIELDS } from './receipt.js'

/** Fingerprint label written at the end of every task book. */
const FINGERPRINT_HEADING = '## 任务书指纹（插件附加）'

const SIZE_TEXT = { small: '小', medium: '中', large: '大' }

/** Stable short fingerprint of a prompt or a delivered file. */
export function sha12(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 12)
}

/** The complete file text one built-in write stores, including the appended fingerprint block. */
function builtInTaskBookFileTextOf(body, fingerprint) {
  return `${body}\n\n${FINGERPRINT_HEADING}\nsha12: ${fingerprint}\n`
}

/**
 * Write a task book: the prompt itself, then the fingerprint block.
 *
 * A controlled built-in book also carries the server-generated issuance id of this one signing. The id
 * lives above the fingerprint block, so the existing semantic fingerprint and whole-file checks cover it;
 * an ordinary book stays byte-for-byte what it was.
 * @param path - absolute task book path
 * @param prompt - rendered prompt
 * @param options - `{ controlled, issuanceId, exclusive }`; when `controlled` is true a missing issuance
 *   id is generated here, so callers never pass untrusted input as the identity. With `exclusive` the
 *   write refuses an existing path (`wx`) instead of replacing it, which a reissued book relies on.
 * @returns `{ path, sha12, issuanceId?, prompt }` with the fingerprint of the covered prompt body
 */
export async function writeTaskBook(path, prompt, { controlled = false, issuanceId = '', exclusive = false } = {}) {
  const base = String(prompt ?? '')
  const identity = controlled === true ? (String(issuanceId ?? '').trim() || randomUUID()) : ''
  const text = identity === '' ? base : `${base}${controlledIssuanceBlock(identity)}`
  const fingerprint = sha12(text)
  const body = builtInTaskBookFileTextOf(text, fingerprint)
  try {
    if (exclusive === true) {
      // A reissued book must never replace bytes another run already wrote at the same path; `wx`
      // makes the final write itself the protected, non-overwriting step.
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, body, { encoding: 'utf8', flag: 'wx' })
    } else {
      await writeTextAtomic(path, body, 'utf8')
    }
  } catch (error) {
    const reason = error?.code === 'EEXIST'
      ? '这个路径已经有一份任务书，重新签发不覆盖已有文件'
      : (error?.code ?? error?.message ?? '未知错误')
    throw new Error(`slice_module：任务书 ${path} 写不进去（${reason}）`)
  }
  return {
    path,
    sha12: fingerprint,
    ...(identity === '' ? {} : { issuanceId: identity }),
    prompt: text
  }
}

/**
 * What is really at the path a task book is about to be signed at.
 *
 * The five states are told apart on purpose: only a path where nothing exists may be signed as a new
 * book, and an ordinary file that is already there is an old signing whose bytes have to survive until
 * the state write that replaces them really lands. A link (dangling or not), anything that is not a
 * regular file and a file that cannot be read are never signed over and never signed through.
 * @param path - absolute task book path
 * @returns `{ state, bytes?, problem? }`; `state` is `'missing'`, `'file'`, `'dangling-link'`,
 *   `'link'`, `'other'` or `'unreadable'`
 */
export async function taskBookPathStateOf(path) {
  let info = null
  try {
    info = await lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing' }
    return { state: 'unreadable', problem: String(error?.code ?? error?.message ?? '未知错误') }
  }
  if (info.isSymbolicLink()) {
    try {
      await stat(path)
      return { state: 'link' }
    } catch (error) {
      if (error?.code === 'ENOENT') return { state: 'dangling-link' }
      return { state: 'unreadable', problem: String(error?.code ?? error?.message ?? '未知错误') }
    }
  }
  if (!info.isFile()) return { state: 'other' }
  try {
    return { state: 'file', bytes: await readFile(path) }
  } catch (error) {
    return { state: 'unreadable', problem: String(error?.code ?? error?.message ?? '未知错误') }
  }
}

/** What each path state means in one sentence a person can act on. */
const TASK_BOOK_PATH_STATE_TEXT = Object.freeze({
  'dangling-link': '一个指向不存在目标的符号链接',
  link: '一个指向别处的符号链接',
  other: '一个不是普通文件的条目（目录、设备或管道）',
  unreadable: '一个读不出来的条目'
})

/**
 * Sign a task book without losing the file that is already at its path.
 *
 * The bytes are written to a staging file next to the target; `publish()` replaces the target with it
 * and `restore()` puts the old bytes back (or removes the new file when there was none). A caller that
 * publishes inside the module write and restores when that write is rejected therefore never loses an
 * old signing to a revoked authorization, a version conflict or a cancellation. Every other state of
 * the path refuses here, before anything is written. Both steps stay inside this one signing:
 * `publish()` refuses when the path changed since staging, and `restore()` leaves a file another
 * session signed after the publish exactly as it is.
 * @param path - absolute task book path
 * @param prompt - rendered prompt
 * @param options - `{ controlled, issuanceId }`, same meaning as in `writeTaskBook`
 * @returns `{ path, sha12, prompt, issuanceId?, state, publish, restore, discard }`; `restore()` answers
 *   `{ restored, reason }`
 * @throws when the path is not a plain missing place or an ordinary readable file
 */
export async function stageTaskBook(path, prompt, { controlled = false, issuanceId = '' } = {}) {
  const state = await taskBookPathStateOf(path)
  if (state.state !== 'missing' && state.state !== 'file') {
    throw new Error(`slice_module：任务书 ${path} 现在是${TASK_BOOK_PATH_STATE_TEXT[state.state]}`
      + `${state.problem === undefined ? '' : `（${state.problem}）`}，既不是「不存在」也不是普通旧文件；`
      + '只有确实不存在才按新建处理，这次没有写任何东西')
  }
  const base = String(prompt ?? '')
  const identity = controlled === true ? (String(issuanceId ?? '').trim() || randomUUID()) : ''
  const text = identity === '' ? base : `${base}${controlledIssuanceBlock(identity)}`
  const fingerprint = sha12(text)
  const body = builtInTaskBookFileTextOf(text, fingerprint)
  await mkdir(dirname(path), { recursive: true })
  const token = randomBytes(6).toString('hex')
  const staged = `${path}.${process.pid}.${token}.staged`
  // The signing this one replaces is kept beside the staged file as private recovery material of this
  // signing. It is written only when there really is a file to replace, it is never read as a book, and
  // `restore()` / `discard()` remove it again; what it buys is that a process which leaves between the
  // publication and the state write - and therefore can never run `restore()` - does not take the only
  // copy of the replaced signing with it.
  const previousPath = `${path}.${process.pid}.${token}.previous`
  try {
    const handle = await open(staged, 'wx')
    try {
      await handle.writeFile(body, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (error) {
    await rm(staged, { force: true }).catch(() => {})
    throw new Error(`slice_module：任务书 ${path} 的待签文件写不进去（${error?.code ?? error?.message ?? '未知错误'}）`)
  }
  let published = false
  // Whether `previousPath` currently holds the only copy of the signing this one replaced. It stops being
  // the only copy the moment `restore()` really put the old bytes back, and it never becomes one for a
  // signing that really landed or that never published.
  let previousOnlyCopy = false
  const publishedBytes = Buffer.from(body, 'utf8')
  const sameBytes = (left, right) => Buffer.isBuffer(left) && Buffer.isBuffer(right) && left.equals(right)
  return {
    path,
    sha12: fingerprint,
    prompt: text,
    ...(identity === '' ? {} : { issuanceId: identity }),
    state: state.state,
    previousPath,
    /** Replace the target with the staged bytes; a second call is a no-op. */
    async publish() {
      if (published) return
      // The path may have been signed by another session since this staging read it. Publishing over
      // that file would lose the other signing, so the path is compared again right before the rename.
      const now = await taskBookPathStateOf(path)
      const untouched = now.state === 'missing'
        ? state.state === 'missing'
        : now.state === 'file' && state.state === 'file' && sameBytes(now.bytes, state.bytes)
      if (!untouched) {
        throw new Error(`slice_module：任务书 ${path} 在这次签发之后被别的会话换过（现在不是签发时看到的那一份）；`
          + '这次没有覆盖别的签发，也没有改状态')
      }
      if (state.state === 'file') {
        try {
          const handle = await open(previousPath, 'wx')
          try {
            await handle.writeFile(state.bytes)
            await handle.sync()
          } finally {
            await handle.close()
          }
        } catch (error) {
          await rm(previousPath, { force: true }).catch(() => {})
          throw new Error(`slice_module：任务书 ${path} 的旧签发没能留成这次签发的私有恢复材料`
            + `（${error?.code ?? error?.message ?? '未知错误'}）；这次没有覆盖任何签发，也没有改状态`)
        }
      }
      await rename(staged, path)
      published = true
      previousOnlyCopy = state.state === 'file'
    },
    /** Put the old file back after a rejected write; a second call is a no-op. */
    async restore() {
      if (!published) {
        await rm(staged, { force: true }).catch(() => {})
        return { restored: false, reason: 'not-published' }
      }
      published = false
      // Only this call's own publish may be undone: a file another session signed at this path after
      // the publish is not this call's to replace or remove.
      const now = await taskBookPathStateOf(path)
      if (now.state !== 'file' || !sameBytes(now.bytes, publishedBytes)) {
        return { restored: false, reason: 'replaced' }
      }
      if (state.state === 'file') await writeTextAtomic(path, state.bytes, 'utf8')
      else await rm(path, { force: true })
      await rm(previousPath, { force: true }).catch(() => {})
      previousOnlyCopy = false
      return { restored: true, reason: '' }
    },
    /**
     * Drop the staging file of a signing, and the private recovery material with it unless it is still
     * the only copy of the signing this one replaced. A write whose result is unknown, or whose rollback
     * could not put the old signing back, therefore never takes the only copy with it.
     * @param options - `{ landed }`; `landed: true` says the state write this signing belonged to really
     *   replaced the state file, so nothing has to stay behind
     */
    async discard({ landed = false } = {}) {
      await rm(staged, { force: true }).catch(() => {})
      if (landed !== true && previousOnlyCopy === true) return
      await rm(previousPath, { force: true }).catch(() => {})
    }
  }
}

/**
 * The complete file identity of one built-in task book, rebuilt from what `writeTaskBook` returned.
 *
 * The prompt already carries any controlled issuance block, and the fingerprint trailer is fixed by this
 * module, so the exact bytes are recovered from the writer's own return without trusting a later readback.
 * The full SHA-256 covers the issuance line and the trailer as well, so a replacement that keeps only the
 * short semantic sha12 is still not mistaken for the file this writer stored. Unchanged default returns
 * and unchanged stored bytes keep both existing issuance generations exactly as they were.
 * @param written - `{ prompt, sha12 }` returned by `writeTaskBook`
 * @returns `{ fileSha256, fileBytes }`; empty values when the return does not name a complete issued book
 */
export function writtenTaskBookFileOf(written) {
  const body = typeof written?.prompt === 'string' ? written.prompt : ''
  const fingerprint = typeof written?.sha12 === 'string' ? written.sha12 : ''
  if (body === '' || !/^[0-9a-f]{12}$/.test(fingerprint) || sha12(body) !== fingerprint) {
    return { fileSha256: '', fileBytes: 0 }
  }
  const content = builtInTaskBookFileTextOf(body, fingerprint)
  return {
    fileSha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    fileBytes: Buffer.byteLength(content, 'utf8')
  }
}

/**
 * The issuance stamp every controlled built-in task book carries.
 *
 * A re-dispatch of the same material can render the same instructions; the stamp is generated by the
 * server for this one signing and is covered by the task book fingerprint, so two issuances of one text
 * never share a fingerprint. It is not a receipt field: the child only needs the task book fingerprint.
 * @param identity - server-generated issuance id
 * @returns the block appended to the prompt above the fingerprint block
 */
function controlledIssuanceBlock(identity) {
  return [
    '',
    `> 本次签发编号：\`${identity}\`（正式内置派发每次单独签发；任务书指纹覆盖这一行，`
      + '同一段文字重新签发也会得到新的指纹，旧签发下的回执、旧路径和旧原件不能代替这一次。）'
  ].join('\n')
}

/**
 * The fingerprint a built-in task book prints in its appended block, after checking it against the
 * prompt above that block. The block is fixed by `writeTaskBook`; a file without it or with a value
 * that no longer matches its own body is not a task book this plugin wrote, so it has no fingerprint.
 * @param text - the file contents as read from disk
 * @returns the verified 12 hex digits, or '' when the block is missing, malformed or stale
 */
export function taskBookFingerprintOf(text) {
  const value = String(text ?? '')
  const marker = `\n\n${FINGERPRINT_HEADING}\nsha12: `
  const cut = value.lastIndexOf(marker)
  if (cut < 0) return ''
  const shown = value.slice(cut + marker.length)
  if (!/^[0-9a-f]{12}\n?$/.test(shown)) return ''
  const fingerprint = shown.trim()
  // The printed value only counts when the bytes it claims to cover still hash to it.
  return sha12(value.slice(0, cut)) === fingerprint ? fingerprint : ''
}

/**
 * The short message the Lead forwards to the child agent.
 * @param path - absolute task book path
 * @param fingerprint - sha12 of the prompt
 * @returns three lines naming the file and its fingerprint
 */
export function dispatchMessage(path, fingerprint) {
  return [
    `你的完整任务书在文件：${path}`,
    `任务书指纹 sha12: ${fingerprint}`,
    '先 read 该文件全文，再严格按文件里的流程、纪律与末尾 JSON 回执格式执行；本条消息不是任务内容，不要凭它猜任务。'
  ].join('\n')
}

/**
 * The instructions an external task book ends with. Nothing in them depends on the fingerprint, so
 * the bytes hashed below are fixed before the fingerprint exists.
 * @returns the closing lines of every external task book
 */
function externalFootnoteLines() {
  return [
    '## 任务书指纹（插件附加）',
    '',
    '这一节的 sha12 覆盖整份任务书：从第一行起到「sha12:」这一行之前的每个 UTF-8 字节，',
    '含尾注和尾注后的空行。派发前插件会重新读这个文件、按同一规则再算一次，对不上就不启动。',
    ''
  ]
}

/** The last line of an external task book: the fingerprint of everything above it. */
const EXTERNAL_TRAILER = /^sha12: ([0-9a-f]{12})\n$/

/**
 * Split an external task book into the bytes its fingerprint covers and the value written on its last
 * line. The trailer is mandatory: a file without a readable `sha12:` line is not one this plugin
 * wrote, so it can never be run.
 * @param text - the file contents as read from disk
 * @returns `{ body, fingerprint }`, or null when the last line is no fingerprint trailer
 */
function splitExternalTaskBook(text) {
  const value = String(text ?? '')
  if (!value.endsWith('\n')) return null
  const cut = value.lastIndexOf('\n', value.length - 2)
  const last = cut < 0 ? value : value.slice(cut + 1)
  const trailer = EXTERNAL_TRAILER.exec(last)
  if (trailer === null) return null
  return { body: value.slice(0, cut + 1), fingerprint: trailer[1] }
}

/**
 * The bytes an external task book's fingerprint covers: the whole file except its last line.
 * @param text - the file contents as read from disk
 * @returns the covered prefix, or the whole text when it carries no fingerprint trailer
 */
export function externalTaskBookBody(text) {
  const split = splitExternalTaskBook(text)
  return split === null ? String(text ?? '') : split.body
}

/**
 * Write an external task book: the prompt, the fixed footnote, and then a fingerprint that covers
 * every byte above it — footnote and final newline included.
 *
 * The built-in `writeTaskBook` keeps its own meaning: its short fingerprint covers the prompt body
 * only and the footnote shows that value. An external dispatch needs the stricter rule, because the
 * only thing tying the runner's prompt to the one the plugin decided is the bytes it can recompute.
 * @param path - absolute task book path
 * @param prompt - rendered prompt
 * @returns `{ path, sha12 }` with the fingerprint of the whole file above the trailer
 */
export async function writeExternalTaskBook(path, prompt) {
  const body = `${String(prompt ?? '')}\n\n${externalFootnoteLines().join('\n')}`
  const fingerprint = sha12(body)
  try {
    await writeTextAtomic(path, `${body}sha12: ${fingerprint}\n`, 'utf8')
  } catch (error) {
    throw new Error(`slice_module：外部任务书 ${path} 写不进去（${error?.code ?? error?.message ?? '未知错误'}）`)
  }
  return { path, sha12: fingerprint }
}

/**
 * Whether a file read back from disk is still the exact task book the dispatch recorded. The last line
 * has to be there and has to name the registered fingerprint: deleting it or replacing it with another
 * valid-looking value is a change to the file just like editing the body.
 * @param text - the file contents as read from disk
 * @param expected - the fingerprint the dispatch record holds
 * @returns true when the recalculated value and the trailer both match
 */
export function externalTaskBookMatches(text, expected) {
  const split = splitExternalTaskBook(text)
  if (split === null) return false
  const wanted = String(expected ?? '')
  if (split.fingerprint !== wanted) return false
  return sha12(split.body) === wanted
}

/**
 * The full SHA-256 of one byte sequence, over exactly those bytes (never over re-encoded text).
 * @param bytes - the file contents as they are on disk
 * @returns the lowercase hex digest
 */
function sha256HexOf(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * How one task book's bytes were issued, and which fingerprint really belongs to them.
 *
 * This is the one place both channels ask, so the two writers can never be told apart by a heading they
 * share: the caller says which writer it already knows issued the file (`channel`), the bytes are hashed
 * as they are, and the semantic fingerprint is the one that writer prints. A built-in file that carries
 * the appended block must still verify it, and an external book must still carry its footnote and trailer:
 * a stale, half-written or mismatched mark is a refusal, never a silent fall back to the plain byte rule.
 * Only bytes that carry no issue mark at all are read as a plain file, where the whole-file SHA-256 prefix
 * is the fingerprint, exactly as older callers spelled it.
 * @param bytes - the file contents as they are on disk
 * @param options - `{ channel }`; `builtin` for the books this plugin writes, `external` for the read-only
 *   CLI dispatches, `raw` when the caller knows the file was never issued by either writer
 * @returns `{ kind, sha12, fileSha256 }`, or `{ kind, fileSha256, problem }` when the marks do not verify
 */
export function taskBookIssueOf(bytes, { channel = 'builtin' } = {}) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes ?? ''), 'utf8')
  const fileSha256 = sha256HexOf(buffer)
  const text = buffer.toString('utf8')
  if (channel === 'external') {
    const split = splitExternalTaskBook(text)
    if (split === null) {
      return {
        kind: 'external', fileSha256,
        problem: '外部任务书末尾没有插件写的 sha12 尾注：这不是外部派发能启动的那一份，不按普通文件放行'
      }
    }
    if (sha12(split.body) !== split.fingerprint) {
      return {
        kind: 'external', fileSha256,
        problem: '外部任务书的 sha12 尾注和它覆盖的字节对不上（文件改过或没写完）：不按普通文件放行'
      }
    }
    return { kind: 'external', sha12: split.fingerprint, fileSha256 }
  }
  if (channel === 'raw') return { kind: 'raw', sha12: fileSha256.slice(0, 12), fileSha256 }
  // The built-in writer appends the fingerprint block itself, and its value has to cover the prompt above
  // it. A file with the block but without a verifying value is damaged, not a plain file.
  const issued = taskBookFingerprintOf(text)
  if (issued !== '') return { kind: 'builtin', sha12: issued, fileSha256 }
  if (!text.includes(FINGERPRINT_HEADING)) return { kind: 'raw', sha12: fileSha256.slice(0, 12), fileSha256 }
  return {
    kind: 'builtin', fileSha256,
    problem: '任务书上有插件写的指纹块，但块里的指纹和文件对不上（改过或没写完）：不按普通文件放行'
  }
}

/**
 * Whether the calling agent can see one tool in the host tool table. A missing table, a table without
 * `get`, or a lookup that throws all mean "not visible": a dispatch must never guess.
 * @param tools - host tool table, or null when the caller has none
 * @param name - tool name
 * @param agent - calling agent, used as the viewing scope
 * @returns true when the table returns a definition for the name and the agent
 */
export function toolVisible(tools, name, agent) {
  if (tools === null || tools === undefined || typeof tools.get !== 'function') return false
  try {
    const found = tools.get(name, agent)
    return found !== undefined && found !== null
  } catch {
    return false
  }
}

/** Parameters a `subagent` tool declares once per-call model selection is switched on. */
const MODEL_SELECTION_PARAMETERS = ['provider', 'model', 'reasoning_effort']

/**
 * The parameter table of one tool definition. The host registry hands back the tool object built by
 * `defineTool`, which keeps the JSON Schema under `parameters`; a wrapped or older registry may keep it
 * under `_def.parameters` or `schema.parameters`. A definition written in the flat author-facing
 * dialect (one entry per argument, no `properties` wrapper) is returned as it is.
 * @param definition - whatever the tool table returned for one name
 * @returns the property table, or null when the definition carries none
 */
function toolParameterTable(definition) {
  const parameters = definition?._def?.parameters ?? definition?.parameters ?? definition?.schema?.parameters
  if (!isPlainObject(parameters)) return null
  return isPlainObject(parameters.properties) ? parameters.properties : parameters
}

/**
 * Whether one tool takes the child model per call. The newer `dsh-tool-subagent` declares
 * `provider`, `model` and `reasoning_effort` as parameters when its `modelSelection` option is on, so a
 * profile that switched it on makes the plugin settings `roles` / `reasoningEfforts` effective by
 * themselves. Anything unreadable — no table, no such tool, a definition without a parameter table, a
 * lookup that throws — means "cannot select per call", never a guess.
 * @param tools - host tool table, or null when the caller has none
 * @param toolName - tool name to inspect
 * @param agent - calling agent, used as the viewing scope
 * @returns true when the tool declares all three model parameters
 */
export function toolSupportsModelSelection(tools, toolName, agent) {
  if (typeof toolName !== 'string' || toolName === '') return false
  if (!toolVisible(tools, toolName, agent)) return false
  try {
    const table = toolParameterTable(tools.get(toolName, agent))
    if (table === null) return false
    return MODEL_SELECTION_PARAMETERS.every((key) => Object.hasOwn(table, key))
  } catch {
    return false
  }
}

/**
 * Which subagent tool instance carries one role. The role only has to name it: an explicit
 * `subagentTools[role]` wins, a tool named `subagent_<role>` is used by convention when it is visible,
 * and the plain `subagent` tool is the fallback. Whether that instance decides the child session model
 * through its own `agentOptions` or takes the model per call is a property of the tool itself, which
 * `toolSupportsModelSelection` answers. Without a tool table the convention is trusted, because the
 * caller cannot check it and `dispatch-check` checks it before dispatching.
 * @param options - `{ config, role, tools, agent }`; `tools` is the host tool table or null
 * @returns `{ tool, source }`; `source` is `config`, `convention` or `fallback`
 */
export function resolveRoleTool({ config, role, tools = null, agent = null } = {}) {
  const explicit = String(config?.subagentTools?.[role] ?? '').trim()
  if (explicit !== '') return { tool: explicit, source: 'config' }
  const convention = `subagent_${role}`
  if (tools === null) return { tool: convention, source: 'convention' }
  if (toolVisible(tools, convention, agent)) return { tool: convention, source: 'convention' }
  return { tool: 'subagent', source: 'fallback' }
}

/**
 * Name of one dispatched child. The host keeps the children of a session by name, so a module that was
 * restarted (`planGeneration` > 1) suffixes its children: an old plan's child keeps its own name and the
 * new plan can still start its own child under this one.
 * @param options - `{ role, id, slice, detail }`; `id` is the Slice or part id the name is built from
 * @returns the child name
 */
export function childNameOf({ role, id, slice, detail = '' } = {}) {
  const generation = Number.isInteger(slice?.generation) ? slice.generation : 1
  const base = `${String(role)}-${String(id ?? '').toLowerCase()}${detail}`
  return generation > 1 ? `${base}-g${generation}` : base
}

/**
 * Name of the fixer of one formal fix round. Every formal fix gets a child of its own, so the previous
 * fixer keeps the context it was dispatched with and the new one starts from its own task book; the round
 * is part of the name, which also keeps it apart from the implementer (`tasker-<slice>`) and from the
 * fixer of another round. The role itself stays `tasker`, so the Tasker settings and the receipt contract
 * do not change.
 * @param options - `{ slice, part, round }`; `part` defaults to the Slice id and `round` to 1
 * @returns the child name
 */
export function fixerNameOf({ slice, part, round } = {}) {
  const sliceId = String(slice?.id ?? '')
  const partId = typeof part === 'string' && part !== '' ? part : sliceId
  const number = Number.isInteger(round) && round > 0 ? round : 1
  return childNameOf({ role: 'tasker', id: partId, slice, detail: `-r${number}` })
}

/**
 * The target of one review dispatch of a new-protocol Slice. Such a Slice keeps one Reviewer per part:
 * while the recorded dispatch still belongs to the calling session, the same subagent tool, the same
 * tier, the same route and the same effort, the next round continues that child instead of starting
 * another one. The tier is compared as well as the resolved route and effort: two tiers can resolve to
 * the same model and effort today and still be different dispatch identities, and a continued child
 * may never change its tier. An independent final review, another part, an invalidated or skipped
 * round, an unreadable or missing record, a round that has not been received back yet, an empty
 * identity, or any mismatch falls back to a fresh child. Old Slice records carry no such identity and
 * an external round has no child to continue, so both keep dispatching new. A caller that cannot name
 * a complete usable identity gets `new`: this function never guesses that a child can be continued.
 * @param options - `{ slice, part, sessionId, route, effort, tool, tier, independent, fallbackName }`;
 *   `fallbackName` is the name the caller would use for a fresh child, `tier` the effective review tier
 *   of the round about to start
 * @returns `{ name, transport }`; `transport` is `continue` only for the recorded child
 */
export function reviewTargetOf({
  slice, part, sessionId, route, effort, tool, tier, independent, fallbackName
} = {}) {
  const fresh = { name: String(fallbackName ?? ''), transport: 'new' }
  if (slice?.reviewFlow !== 2 || independent === true) return fresh
  // A caller that cannot name who is asking, through which tool, at which tier cannot prove the
  // recorded child is still usable, so it must dispatch a new one instead of guessing.
  if (String(sessionId ?? '') === '' || String(tool ?? '') === '') return fresh
  const partId = String(part ?? '')
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  let prior = null
  for (const review of reviews) {
    if (!isPlainObject(review) || String(review.part ?? '') !== partId) continue
    prior = review
  }
  if (prior === null) return fresh
  if (prior.invalidated === true || prior.skipped === true) return fresh
  if (prior.ingestedAt === null || prior.ingestedAt === undefined || prior.ingestedAt === '') return fresh
  if (prior.independent === true || prior.mode === 'independent') return fresh
  // The built-in dispatch record is the normal home of the identity; a round that kept it in a
  // built-in-shaped `dispatch` record instead is still readable, while an external record (a CLI with no
  // child of ours) never names a continuable child and therefore stays new.
  const record = isPlainObject(prior.builtinDispatch)
    ? prior.builtinDispatch
    : (isPlainObject(prior.dispatch) && typeof prior.dispatch.name === 'string' ? prior.dispatch : null)
  if (record === null) return fresh
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  const recordedTool = typeof record.tool === 'string' ? record.tool.trim() : ''
  const recordedSession = typeof record.sessionId === 'string' ? record.sessionId.trim() : ''
  // An empty identity is no identity: the record has to name the child, the tool and the session.
  if (name === '' || recordedTool === '' || recordedSession === '') return fresh
  const priorTier = String(prior.tier ?? record.tier ?? '').trim()
  const currentTier = String(tier ?? '').trim()
  if (priorTier === '' || currentTier === '' || priorTier !== currentTier) return fresh
  const same = (stored, current) => String(stored ?? '') === String(current ?? '')
  if (!same(recordedSession, sessionId)) return fresh
  if (!same(recordedTool, tool)) return fresh
  if (!same(record.route, route)) return fresh
  if (!same(record.effort, effort)) return fresh
  return { name, transport: 'continue' }
}

/**
 * Whether one review round is the first real review of its part. The new protocol reads this to pick the
 * book: an initial round reviews the part's design and implementation in full, while a later round only
 * re-checks the original goal and the direct regression. Only a round that was really received counts as
 * an earlier review; an invalidated round and a user-skipped round produced no conclusion to re-check, so
 * the round after them is still the first real review of the part.
 * @param options - `{ slice, part, round }`; `part` is the part the round about to start judges
 * @returns true when no earlier received review of the same part exists
 */
export function isInitialPartReview({ slice, part, round } = {}) {
  const partId = String(part ?? '')
  const current = Number.isInteger(round) ? round : null
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  return !reviews.some((review) => {
    if (!isPlainObject(review) || String(review.part ?? '') !== partId) return false
    if (review.invalidated === true || review.skipped === true) return false
    if (review.ingestedAt === null || review.ingestedAt === undefined || review.ingestedAt === '') return false
    // Only an earlier round can make this a re-review; an unknown round number cannot prove it is earlier.
    if (current !== null && (!Number.isInteger(review.round) || review.round >= current)) return false
    return true
  })
}

/**
 * Lines that bind one plan's task books to their generation. A restarted module must not accept a delivery
 * fingerprinted by the previous plan's book, even when the book's subject did not change, so the generation
 * becomes part of the bytes the fingerprint covers.
 * @param module - the module document
 * @returns zero lines for the first plan, one notice block after a restart
 */
function planGenerationLines(module) {
  const generation = Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
  if (generation <= 1) return []
  return ['', `> 计划代号：第 ${generation} 代。回执里的任务书指纹必须来自这一代的任务书，上一代的回执不会被收。`]
}


/**
 * Which tool and model one dispatch goes to. The role resolves to a tool through `resolveRoleTool`
 * (explicit `config.subagentTools`, then the `subagent_<role>` convention, then the plain `subagent`
 * tool). Two host shapes are possible for that tool: one takes `provider` / `model` /
 * `reasoning_effort` per call, so the plugin settings `roles` and `reasoningEfforts` reach the child
 * directly; the other takes none of them and the model comes from the instance's `agentOptions`.
 * `toolSupportsModelSelection` tells the two apart, and the example carries the model parameters only
 * when the tool really accepts them.
 * @param options - `{ config, role, name, route, effort, tools, agent }`; `role` is `designer`, `task`
 *   or `reviewer`; `route` and `effort` replace the role configuration when given; `tools` and `agent`
 *   are the caller's tool table and viewing scope, null when the caller has none
 * @returns `{ role, name, tool, source, provider, model, reasoningEffort, modelSelection, example,
 *   receiptContract, transport? }`; `tool` is the subagent instance name to call, `source` says how it
 *   was resolved (`config`, `convention` or `fallback`), provider and model are null when the route
 *   names no provider/model pair, `modelSelection` says whether the examples could pass them to the
 *   tool, and the receipt contract names the role a receipt has to carry plus the fields it must not
 *   leave out. `transport` appears only when the caller names it: `new` keeps the `subagent` example,
 *   `continue` sends the task book to the child an earlier round already started and therefore carries
 *   no model parameters
 */
export function dispatchHint({
  config, role, name, route, effort, tools = null, agent = null, transport
} = {}) {
  const configured = typeof route === 'string' && route !== '' ? route : config?.roles?.[role] ?? ''
  const parsed = splitRoute(configured)
  const explicitRoute = parsed.model !== ''
  const statedEffort = effort === undefined ? config?.reasoningEfforts?.[role] : effort
  const reasoningEffort = explicitRoute && typeof statedEffort === 'string' && statedEffort !== ''
    ? statedEffort
    : null
  const provider = explicitRoute ? parsed.provider : null
  const model = explicitRoute ? parsed.model : null
  const { tool, source } = resolveRoleTool({ config, role, tools, agent })
  const modelSelection = toolSupportsModelSelection(tools, tool, agent)
  // `description` and `prompt` are declared by every host version of the subagent tool; `name` and
  // `cwd` are optional extras. The current runtime takes them, while an older `dsh-tool-subagent`
  // (0.1.0-rc.7 and its neighbours) silently ignores them and the child then keeps the parent
  // session working directory.
  const parts = [
    `name: '${String(name ?? '')}'`,
    'description: <一句话说明这次派发>',
    'cwd: <工作目录的绝对路径>',
    'prompt: <把 dispatchMessage 的三行原样放进来>'
  ]
  if (modelSelection && provider !== null && model !== null) {
    parts.push(`provider: '${provider}'`, `model: '${model}'`)
    if (reasoningEffort !== null) parts.push(`reasoning_effort: '${reasoningEffort}'`)
  }
  const modelNote = modelSelection
    ? perCallModelNote({ role, provider, model, effort: reasoningEffort })
    : instanceModelNote({ role, tool, source, provider, model, effort: reasoningEffort })
  const transportMode = transport === 'continue' ? 'continue' : transport === 'new' ? 'new' : null
  const example = transportMode === 'continue'
    ? continueExample({ name })
    : `${tool}({ ${parts.join(', ')} })\n${modelNote}`
  return {
    role,
    name,
    tool,
    source,
    provider,
    model,
    reasoningEffort,
    modelSelection,
    ...(transportMode === null ? {} : { transport: transportMode }),
    example: `${example}\n${receiptReminderLine()}`,
    receiptContract: {
      role: role === 'task' ? 'tasker' : role,
      required: [...RECEIPT_REQUIRED_FIELDS]
    }
  }
}

/**
 * The example of a continued dispatch: the Lead messages the child an earlier round already started,
 * so there is no fresh child and no model parameter to pass. The task book still has to be read by the
 * child, which is why the message stays the three-line dispatch message.
 * @param options - `{ name }`; the child to continue
 * @returns the example lines
 */
function continueExample({ name } = {}) {
  return `send_message({ agent: '${String(name ?? '')}', message: <把 dispatchMessage 的三行原样放进来> })\n`
    + '续聊：把新的任务书路径和指纹原样发过去就行；不重新选模型、不换档位，也不要重新 subagent 同名。'
    + '如果 `list_agents` 里已经没有这个子智能体，停下说明这次续聊的对象不在了，让调用方决定下一步；不要自己换成另一个子智能体或另一个角色。'
}

/**
 * The sentence for a tool that takes the child model per call. The settings decide which route goes
 * out, but handing that route to the tool is not a promise that the host accepts it: the session allow
 * list is a snapshot taken when the session was created, so the sentence carries the same precondition
 * and the same way out that the dispatch note in `dispatch-check` states. Without a configured route
 * there is nothing to promise, and the instance default is named instead.
 * @param options - `{ role, provider, model, effort }`
 * @returns one Chinese sentence
 */
function perCallModelNote({ role, provider, model, effort }) {
  if (provider === null || model === null) return `没有配 roles.${role}，这次沿用工具实例的默认模型。`
  const level = effort === null ? '' : `，档位 ${effort}`
  return `按设置里的角色路由派发（${provider}/${model}${level}），把这条路由按次传给工具实例：`
    + '前提是实例支持按次选模型、且这条路由在当前会话允许；被拒就停下说明，不要换成别的模型。'
}

/**
 * The sentence for a tool that takes no model parameters: the instance registered in the profile
 * decides the child session model, so the example must not carry any of them.
 * @param options - `{ role, tool, source, provider, model, effort }`
 * @returns one Chinese sentence
 */
function instanceModelNote({ role, tool, source, provider, model, effort }) {
  if (tool === 'subagent') return '继承父会话模型（父会话换过模型时就跟着变），报告里写实际模型和档位。'
  if (source === 'convention') {
    return `\`${tool}\` 是按 \`subagent_${role}\` 约定自动找到的实例，模型由它的 \`agentOptions\` 决定；`
      + `想换一个就在设置里填 \`subagentTools.${role}\`。`
  }
  return `${pinnedModelSentence({ tool, provider, model, effort })}，不要再传 provider / model。`
}

/**
 * The half sentence that tells the Lead which model a pinned instance really runs on. A tool that
 * takes no model parameters cannot be steered by the route a role or a review tier declares, so the
 * sentence only repeats the declared value and says to follow the instance when the two differ.
 * @param options - `{ tool, provider, model, effort }`
 * @returns a Chinese sentence fragment without a trailing period
 */
function pinnedModelSentence({ tool, provider, model, effort }) {
  const decidedBy = `\`${tool}\` 这个实例的模型由 profile 里它的 \`agentOptions\` 决定`
  if (provider === null || model === null) return `${decidedBy}，报告里如实写实际模型`
  const level = effort === null ? '' : `（推理档位 \`${effort}\`）`
  return `${decidedBy}；这里声明的是 \`${provider}/${model}\`${level}`
    + '，两者不一致时以实例为准，报告里如实写实际模型'
}

/**
 * The reminder the Lead sends along with a dispatch, so the child knows the answer has to be one JSON
 * object. Kept short: it is appended to the `dispatchHint` example and must stay inside one line.
 * @returns the reminder sentence
 */
function receiptReminderLine() {
  return '回执要求：子智能体最后只回复一个合法 JSON 对象'
    + `（必填 ${RECEIPT_REQUIRED_FIELDS.join('、')}），不要夹带散文。`
}

/**
 * How many minutes a dispatched child may stay silent before the Lead asks about progress.
 * @param config - plugin config (`convergenceReminderMinutes` may be missing)
 * @returns the configured minutes, or the shipped default; 0 means the reminder is off
 */
export function convergenceReminderMinutes(config) {
  const value = config?.convergenceReminderMinutes
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_CONVERGENCE_REMINDER_MINUTES
}

/**
 * The roles a dispatch watch can hold, in the order a Slice goes through them. A record written with a
 * role outside this list is ignored, so a hand-edited document can never make an answer fail.
 */
export const DISPATCH_WATCH_ROLES = ['designer', 'reviewer', 'tasker']

const MINUTE_MS = 60_000
const WATCH_KEYS = ['role', 'name', 'part', 'round']

/** Milliseconds of a clock value `currentTime` may hand back, or NaN. */
function clockMsOf(value) {
  if (value instanceof Date) return value.getTime()
  if (value === undefined || value === null) return NaN
  return Date.parse(String(value))
}

/** A part or round field as it is stored on a watch: an absent value stays null. */
function partOf(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * Normalize the dispatch watch kept on a Slice. A record that cannot be read counts as absent: the
 * watch may only ever add a reminder, never block an action or a receipt.
 * @param slice - one Slice record of the module document
 * @returns `{ role, name, part, round, at }`, or null when this Slice is not waiting for anybody
 */
export function dispatchWatchOf(slice) {
  const record = slice?.dispatchWatch
  if (!isPlainObject(record)) return null
  const role = String(record.role ?? '')
  const name = String(record.name ?? '')
  const at = String(record.at ?? '')
  if (!DISPATCH_WATCH_ROLES.includes(role) || name === '' || !Number.isFinite(clockMsOf(at))) return null
  return { role, name, part: partOf(record.part), round: Number.isInteger(record.round) ? record.round : null, at }
}

/**
 * The timer the host was asked to keep for one dispatch watch. It is stored as an extra field on the
 * watch instead of a field of its own, so the watch and its timer are one record and one write.
 * @param slice - one Slice record of the module document
 * @returns the schedule id, or null when this Slice has no timer
 */
export function dispatchWatchScheduleIdOf(slice) {
  const value = slice?.dispatchWatch?.scheduleId
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * Every dispatch watch the module document holds, with how long each one has run and whether it is
 * past the reminder setting.
 * @param module - the module document
 * @param config - plugin config (`convergenceReminderMinutes`; 0 switches the reminder off)
 * @param now - clock value in the shape `currentTime` returns
 * @returns `{ limit, watches, overdue }`; `watches` is `[{ sliceId, role, name, part, round, at,
 *   minutes, late }]` in Slice order, `overdue` the same entries past the limit, longest waiting first
 */
export function dispatchWatchReportOf(module, config, now) {
  const limit = convergenceReminderMinutes(config)
  const nowMs = clockMsOf(now)
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const watches = []
  for (const slice of slices) {
    const watch = dispatchWatchOf(slice)
    if (watch === null) continue
    const minutes = Number.isFinite(nowMs)
      ? Math.max(0, Math.floor((nowMs - clockMsOf(watch.at)) / MINUTE_MS))
      : 0
    watches.push({
      sliceId: String(slice?.id ?? ''),
      ...watch,
      minutes,
      // The setting is the one the dispatch answer named, so the moment it is due is the moment the
      // Lead was told to ask; 0 means the whole mechanism stays quiet.
      late: limit > 0 && minutes >= limit
    })
  }
  const overdue = watches.filter((item) => item.late).sort((left, right) => right.minutes - left.minutes)
  return { limit, watches, overdue }
}

/**
 * The banner an answer carries while a dispatched child is past the reminder setting. It only tells the
 * Lead what to do; the plugin never re-dispatches or cancels anything on its own.
 * @param item - one entry of `dispatchWatchReportOf().overdue`
 * @param limit - the configured minutes
 * @returns a Chinese sentence naming the subagent, when it was dispatched and how long it has been silent
 */
export function dispatchOverdueText(item, limit) {
  return `⏰ 已超时：Subagent \`${String(item?.name ?? '')}\` 自 ${String(item?.at ?? '')} 派出后已 `
    + `${Number(item?.minutes ?? 0)} 分钟没有交回（设定 ${Number(limit)} 分钟）。`
    + '先用 `send_message` 问一下进展，别让它无声卡住；如果它已经不在了，`list_agents` 看一眼再决定重派。'
}

/**
 * The one line `status` adds about what is still out with a subagent, so a person can ask "卡在哪" at
 * any time instead of waiting for the next action.
 * @param report - `dispatchWatchReportOf()` result
 * @returns one Chinese sentence
 */
export function dispatchWatchStatusText(report) {
  const watches = Array.isArray(report?.watches) ? report.watches : []
  if (watches.length === 0) return '在途派发：没有，派出去的活都收回来了。'
  const limit = Number(report?.limit ?? 0)
  const parts = watches.map((item) => {
    const silence = `Subagent \`${String(item?.name ?? '')}\` 已经派出 ${Number(item?.minutes ?? 0)} 分钟`
    if (limit <= 0) return `${silence}（超时提醒已关闭）`
    return item.late
      ? `${silence}，超过设定的 ${limit} 分钟，已经超时`
      : `${silence}，设定 ${limit} 分钟，还没超时`
  })
  return `在途派发：${parts.join('；')}。`
}

/**
 * Mark one Slice as waiting for the subagent that was just dispatched. Called from inside `updateModule`
 * by every action that really hands a task book to a child, so the watch and the dispatch are one write.
 * @param target - the Slice inside the `updateModule` draft
 * @param entry - `{ role, name, part, round, at, scheduleId?, controlled? }`; `scheduleId` is only stored
 *   when a timer was really arranged, so a watch without one keeps exactly the five fields it always
 *   had. `controlled` says this very dispatch is the one the delivery ledger owns: only then is the old
 *   per-Slice watch dropped instead of recorded
 */
export function recordDispatchWatch(target, entry) {
  if (!isPlainObject(target) || !isPlainObject(entry)) return
  // A controlled dispatch only signs its book at this point: the dispatch really exists once its attempt
  // is registered and its trusted start is on record. The old per-Slice watch would say "already out"
  // before any of that and hang a timer on the reading time, so signing clears whatever a previous
  // old-path dispatch left and never records a new one; the per-attempt path owns the reminder. A Slice
  // that merely carries the protocol record but takes the old path this time keeps the old watch: the
  // marker alone is not "this dispatch belongs to the ledger".
  if (entry.controlled === true) {
    delete target.dispatchWatch
    return
  }
  const role = String(entry.role ?? '')
  if (!DISPATCH_WATCH_ROLES.includes(role)) return
  const watch = {
    role,
    name: String(entry.name ?? ''),
    part: partOf(entry.part),
    round: Number.isInteger(entry.round) ? entry.round : null,
    at: String(entry.at ?? '')
  }
  // The timer is written afterwards, once the host really took the task; a watch that never got one keeps
  // its old shape so every reader of it sees the same five fields.
  const scheduleId = typeof entry.scheduleId === 'string' ? entry.scheduleId.trim() : ''
  if (scheduleId !== '') watch.scheduleId = scheduleId
  target.dispatchWatch = watch
}

/**
 * Drop the dispatch watch of one Slice when the result that came back belongs to it. Every field the
 * caller names has to match, so the delivery of one role, part or round never clears another watch.
 * @param target - the Slice inside the `updateModule` draft
 * @param match - `{ role, name, part, round }`; only the fields given are compared
 * @returns true when a watch was dropped
 */
export function clearDispatchWatch(target, match) {
  const watch = dispatchWatchOf(target)
  if (watch === null || !isPlainObject(match)) return false
  const keys = WATCH_KEYS.filter((key) => match[key] !== undefined)
  // A clear that names nothing would drop a watch the caller knows nothing about.
  if (keys.length === 0) return false
  if (keys.some((key) => watch[key] !== match[key])) return false
  delete target.dispatchWatch
  return true
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A bullet list or a placeholder sentence. */
function bulletLines(items, emptyText) {
  const lines = (Array.isArray(items) ? items : []).filter((item) => String(item ?? '').trim() !== '')
  return lines.length === 0 ? [emptyText] : lines.map((item) => `- ${item}`)
}

/**
 * Path and existence of one standards file a caller resolved with `resolveDocPath`. A resolved
 * `{ path, exists }` record and a plain path string are both accepted; an empty path means the
 * caller resolved nothing, so the caller's own default has to be shown instead.
 * @param value - the resolved record, a path string, or nothing
 * @returns `{ path, missing }`
 */
function standardOf(value) {
  if (typeof value === 'string') return { path: value, missing: false }
  const path = String(value?.path ?? '')
  return { path, missing: path !== '' && value?.exists === false }
}

/**
 * One "read this first" line of a standards file. A file that is not there is still named: the note
 * asking for the path to be reported is what lets a Reviewer say the setting points at nothing.
 * @param label - the Chinese label shown before the path
 * @param path - the absolute path of the file
 * @param missing - whether the file was not found
 * @returns one Markdown bullet
 */
function standardLine(label, path, missing = false) {
  return `- ${label}：\`${String(path ?? '')}\`${missing === true ? '（缺失，请报告这个路径）' : ''}`
}

/**
 * The same line as a list, for a setting nobody filled in: an empty path would render two empty
 * backticks that read like a file with no name, so the whole line is left out instead. This is what the
 * code standard lines already do when the caller cannot name the plugin directory.
 * @param label - the Chinese label shown before the path
 * @param path - the absolute path of the file, or empty when nothing was configured
 * @param missing - whether the file was not found
 * @returns one Markdown bullet, or an empty list
 */
function standardLines(label, path, missing = false) {
  const text = String(path ?? '')
  return text === '' ? [] : [standardLine(label, text, missing)]
}

/**
 * The plugin directory with trailing separators trimmed, or an empty string when the caller could not
 * name one: a path nobody can open is worse than no path at all.
 * @param pluginRoot - the plugin directory
 * @returns the trimmed root, or ''
 */
function pluginRootOf(pluginRoot) {
  return typeof pluginRoot === 'string' ? pluginRoot.replace(/[\\/]+$/, '') : ''
}

/**
 * The plugin directory this file ships in, used only when a caller cannot name one: `fixPrompt` falls
 * back to it so a fix round still names the standards it was written against. It is a fallback, not the
 * answer — the fix action passes the plugin root it already holds.
 */
const SELF_PLUGIN_ROOT = pluginRootOf(dirname(dirname(dirname(fileURLToPath(import.meta.url)))))

/**
 * The plugin directory every book and the review package resolve document paths against. A caller that
 * cannot name one gets the installation this file ships in, because a language standard given as a
 * relative path must not be probed against whatever directory the process happens to run in: that
 * answers "missing" in one session and "present" in the next.
 * @param pluginRoot - the plugin directory the caller holds, possibly empty
 * @returns the absolute plugin directory, or '' only when even the installation cannot be named
 */
export function resolvedPluginRootOf(pluginRoot) {
  const named = pluginRootOf(pluginRoot)
  return named === '' ? SELF_PLUGIN_ROOT : named
}

/** Contract wording shown by both task books. */
function contractSection(module, slice) {
  const contract = isPlainObject(module?.contract) ? module.contract : {}
  const asOf = typeof contract.asOf === 'string' && contract.asOf !== '' ? contract.asOf : null
  const lines = [`## 3. 模块契约（截至 ${asOf ?? '还没有决定'}）`, '', `目标：${String(contract.goal ?? '（没有写）')}`, '']
  lines.push('非目标：', ...bulletLines(contract.nonGoals, '（没有）'), '')
  lines.push('验收：', ...bulletLines(contract.acceptance, '（没有）'), '')
  lines.push('决定：', ...decisionLines(module, slice), '')
  return lines
}

/** One field of a decision line: one line of text, with a placeholder when there is nothing written. */
function decisionFieldText(value, placeholder = '（没有写）') {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text === '' ? placeholder : text
}

/**
 * The decisions this Slice has to obey: the module-level ones plus the ones that name it, after every
 * replacement is applied, each with its kind label, the original wording, the reason and the user's own
 * words. A decision a replacement took back is listed apart as history and marked do-not-execute, so the
 * Designer cannot be told to obey something the user has already dropped. A Slice nobody discussed yet
 * gets one sentence that sends the Lead back to the discussion step instead of an empty section: a
 * Designer who designs against requirements nobody confirmed wastes the whole dispatch.
 * @param module - the module document
 * @param slice - the Slice record
 * @returns the section lines of both Designer task books
 */
function sliceDecisionSection(module, slice) {
  const decisions = effectiveDecisionsOf(module, slice?.id)
  const replaced = replacedDecisionsOf(module, slice?.id)
  const lines = ['## 4. 本片已确认的决定', '']
  if (decisions.length === 0 && replaced.length === 0) {
    lines.push(
      '本片还没有记录任何决定；先和用户对齐目标、非目标、验收方法与硬约束，用 `decide` 记下来（见 lead-guide 第 3 节）。',
      ''
    )
    return lines
  }
  if (decisions.length === 0) {
    lines.push(
      '本片记录的决定都被替换掉了，现在没有要落实的；先和用户确认换成什么，用 `decide` 记一条（见 lead-guide 第 3 节）。',
      ''
    )
  } else {
    lines.push(
      ...decisions.map((decision) => `- ${decisionIdTextOf(decision)}：${decisionFieldText(decision?.text)}`
        + ` — 理由：${decisionFieldText(decision?.reason)}`
        + ` — 用户原话：「${decisionFieldText(decision?.userQuote, '（没有记录原话）')}」`),
      '',
      '这些是用户确认过的决定，设计稿要逐条落实；要改契约就停下来问 Lead，不要自己改。',
      ''
    )
  }
  if (replaced.length > 0) {
    lines.push(
      '历史（已作废，不要执行）：',
      '',
      ...replaced.map(({ decision, replacedBy }) => `- ${decisionIdTextOf(decision)}：已被 ${replacedBy} 替换，不要执行。`),
      ''
    )
  }
  return lines
}

/**
 * A map from a voided decision id to the id that took it back, from the `replacedDecisionsOf` result of
 * one Slice scope.
 * @param replaced - the `replacedDecisionsOf` result, or an empty value
 * @returns the map, empty when nothing was taken back in this scope
 */
function replacedByMap(replaced) {
  return new Map((Array.isArray(replaced) ? replaced : []).map(({ decision, replacedBy }) => [
    String(decision?.id ?? ''), replacedBy
  ]))
}

/**
 * One decision line, noting a replacement in both directions. Both notes are written only where the
 * replacement really reached the reader's Slices, because a book that says "void" in one section and
 * "obey this" in the next leaves the Tasker no way to choose.
 * @param decision - one decision entry
 * @param byReplaced - the replaced-to-replacer map of this book's Slice scope
 * @returns one Markdown bullet
 */
function decisionLineText(decision, byReplaced) {
  const id = String(decision?.id ?? '')
  const replaces = typeof decision?.replaces === 'string' ? decision.replaces : ''
  let line = `- ${id}：${String(decision?.text ?? '')}`
  const replacedBy = byReplaced.get(id)
  if (replacedBy !== undefined) line += `（已被 ${replacedBy} 替换）`
  if (replaces !== '' && byReplaced.has(replaces)) line += `（替换 ${replaces}）`
  return line
}

/**
 * One line per recorded decision, with the replacement notes of one Slice scope. The list itself stays
 * module-wide because section 3 is the contract, but validity is judged by `replacedDecisionsOf`, the
 * same rule section 4 reads: a replacement that names another Slice must not mark a decision void here
 * while section 4 still asks the reader to obey it.
 * @param module - the module document
 * @param slice - the Slice record of this task book
 * @returns one line per recorded decision, or a placeholder when none exists
 */
function decisionLines(module, slice) {
  const decisions = Array.isArray(module?.contract?.decisions) ? module.contract.decisions : []
  if (decisions.length === 0) return ['（还没有决定）']
  const byReplaced = replacedByMap(replacedDecisionsOf(module, slice?.id))
  return decisions.map((decision) => decisionLineText(decision, byReplaced))
}

/** The ids and the slice title that must not appear in code or comments. */
function forbiddenLines(module, slice, exceptions = []) {
  const ids = usedIds(module)
  const title = String(slice?.title ?? '').trim()
  const lines = []
  if (ids.length > 0) lines.push(`- 编号：${ids.join('、')}`)
  if (title !== '') lines.push(`- 本 Slice 的标题：${title}`)
  if (lines.length === 0) lines.push('（这个模块还没有编号）')
  const allowed = (Array.isArray(exceptions) ? exceptions : []).filter((item) => typeof item === 'string' && item !== '')
  if (allowed.length > 0) lines.push(`- 例外（可以出现）：${allowed.join('、')}`)
  return lines
}

/** Section explaining which numbers may not leak into the implementation. */
function forbiddenSection(module, slice, exceptions = []) {
  return [
    '## 10. 代码里禁止出现的编号',
    '',
    ...forbiddenLines(module, slice, exceptions),
    '',
    '这些编号和标题不能出现在代码、注释、标识符、测试名、日志和错误信息里。',
    '唯一的例外是测试文件字符串字面量里的测试数据（例如断言用的固定值）。',
    ''
  ]
}

/** Slice definition from the outline, shown to the Designer. */
function sliceDefinitionLines(module, slice) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const workspace = isPlainObject(workspaces[slice?.workspace]) ? workspaces[slice.workspace] : {}
  const dependsOn = Array.isArray(slice?.dependsOn) && slice.dependsOn.length > 0
    ? slice.dependsOn.join('、')
    : '无'
  const lines = [
    `- 编号：${slice?.id ?? ''}`,
    `- 标题：${slice?.title ?? ''}`,
    `- 交付什么：${slice?.delivers ?? ''}`,
    `- 依赖：${dependsOn}`,
    `- 规模：${SIZE_TEXT[slice?.size] ?? slice?.size ?? '未知'}`,
    `- 工作区：${slice?.workspace ?? ''}，根目录 \`${workspace.root ?? ''}\``,
    '- 验收：'
  ]
  const acceptance = Array.isArray(slice?.acceptance) ? slice.acceptance : []
  lines.push(...(acceptance.length === 0 ? ['  - （没有写）'] : acceptance.map((item) => `  - ${item}`)))
  return lines
}

/** Reports of the prerequisite slices, when they already have one. */
function dependencyReportLines(module, slice) {
  const ids = Array.isArray(slice?.dependsOn) ? slice.dependsOn : []
  if (ids.length === 0) return ['这个 Slice 没有前置 Slice。']
  const byId = new Map((module?.slices ?? []).map((item) => [item?.id, item]))
  return ids.map((id) => {
    const report = byId.get(id)?.report
    return `- ${id}：${typeof report === 'string' && report !== '' ? report : '（还没有报告）'}`
  })
}

/** Markdown template the Designer has to follow. */
function designDocTemplateLines() {
  return [
    '## 8. design.md 要写的小节（按顺序）',
    '',
    '1. 要不要拆成几段：要分段做时按顺序写清每段一句话，`design.json` 的 `split.needed` 写 false、',
    '   `split.parts` 每段一句；每段各自检查、各自审查、各算一份预算，最后一起出报告、一次验收。',
    '   真要拆成独立记录的子 Slice，就让 `split.needed` 写 true，插件会停下来问用户。',
    '2. 侧重和理由：从下面五种侧重里选一个，写明 `design.json` 里用的键，并说明理由。',
    '   - `engine-runtime`（引擎运行时）',
    '   - `editor-tool`（编辑器工具）',
    '   - `verify-tool`（验证和调试工具）',
    '   - `shader`（Shader）',
    '   - `plugin-dev`（插件开发）',
    '3. 改动范围：按工作区相对路径列出要改的文件和目录。',
    '4. 架构与契约设计：写清架构边界与模块职责、公开接口与数据结构契约、性能预算与热路径边界、',
    '   安全性/内存与资源生命周期/线程红线，以及关键取舍。复杂架构改动（如引擎运行时、',
    '   RenderGraph/渲染管线资源依赖或复杂状态流转）可以附简短的模块数据流或状态流转图；',
    '   不要写伪代码、内部私有函数签名和 `file:line` 清单，局部实现细节留给 Tasker 决定。',
    '5. 具体风险：每条写成审查时要回答的问题。',
    '6. 验证方法：要跑的命令和需要人工检查的地方。',
    '7. 风险等级和审查档位：`risk` 是面向用户决策的改动后果风险，写低 / 中 / 高；`reviewTier` 是',
    '   审查投入的档位，按真实风险在这三档里选，并说明理由：',
    '   - `high`：C++ 热路径与并发锁、C# 每帧图形管线/RenderGraph、Shader 核心通路/变体/cbuffer',
    '     内存布局、GPU 多帧资源生命周期与同步栅栏、公开接口或持久化格式。',
    '   - `standard`：常规功能、非热路径初始化、编辑器主流程与撤销保存、插件核心逻辑。',
    '   - `light`：局部工具或小界面调整、文档或测试补充、不触及公开接口与热路径的小改动。',
    '   实测改动触及公开接口、头文件或共享布局时只升不降：这类改动行数再少也要按上面的判据升一档。',
    '8. 需要用户决定的问题：每条是是/否或具体取值，附你的建议；没有就写"没有"。',
    ''
  ]
}

/**
 * The `requirements` field of both Designer books. A design only opens it for a few contract-level
 * rules that the Slice has to prove one by one; the book therefore shows the contract-level fields
 * only and never asks for line-level landing points or ready-made examples. The validation keeps
 * accepting the older fields, so a design that still carries them loses nothing.
 * @returns Markdown lines
 */
function designerRequirementLines() {
  return [
    '### `requirements`：场景触发式的契约级硬要求（可选）',
    '',
    '常规或轻量的 Slice 默认省略这一项，后面的流程与其他 Slice 完全一样。遇到必须死守的高危场景时才建议启用 2–4 条（最多 8 条），例如 `high` 档的运行时、图形管线或 Shader 改动，跨模块公开接口或持久化格式变更，或者存在必须守住的不可动区需要 `frozen` 记下来。每条只写契约级内容：',
    '',
    '```json',
    '"requirements": [',
    '  {',
    '    "id": "REQ-1",',
    '    "when": "什么输入、状态或操作顺序",',
    '    "expected": "那时应该看到的结果",',
    '    "never": "不能出现的结果",',
    '    "frozen": [ { "path": "lib/z.js" }, { "boundary": "哪个接口或行为不能变" } ],',
    '    "part": 1',
    '  }',
    ']',
    '```',
    '',
    '- `id` 必填，用 `REQ-1` 到 `REQ-8`，可以跳号但不能重复，按你要的顺序排。编号只用于交付和审查，不要写进代码、注释、标识符、测试名或日志。',
    '- `when` 和 `expected` 必填：分别写能构造出来的输入、状态或操作顺序，和能观察到的结果。写不出能核实的内容，就不算一条要求。',
    '- `never` 可选：写能判定真假的禁止结果，不要写「不能有问题」这类空话。它和 `expected` 一样是硬的。',
    '- `frozen` 可选，最多 4 项：`{ "path": "……" }` 表示这个文件或目录不许动，`{ "boundary": "……" }` 表示这段接口或行为不许变；一个元素只能写其中一种，文件按整个路径段匹配。',
    '- `part`：这份设计分多段做时必填，写这条要求属于第几段（按分段顺序，1 起算）；只有一段时省略。',
    '- 省略就是不要这个字段，**不要写 `null`**：给了 `null` 会按错值退回，不会被当成省略。',
    '- 这里写的路径只能用来查看和核对：不能是绝对路径、不能有 `..`、不能指到模块目录，也不会因为写在这里就扩大 `scope`。',
    ''
  ]
}

/**
 * The optional structured guidance supplement both Designer books describe. It is a formal design
 * record, validated at design ingest and read back as recorded guidance facts; it is never derived by
 * parsing the free prose of `guidance` or design.md, and is never read as impact evidence.
 * @returns Markdown lines
 */
function designerDeliveryGuidanceLines() {
  return [
    '### `deliveryGuidance`：可选的结构化指导补件',
    '',
    '中档或高档任务要把接口、算法约束、失败分支、执行顺序、资源所有权、不变量、反例和测量条件写成结构化字段时，在 `design.json` 里加一个 `deliveryGuidance` 对象。它是正式设计记录的补件：收件校验后会进入任务书的最低指导；不是影响证据，也不改变风险档位。不要从 `guidance` 段落或 `design.md` 里拆字段，也不要把这些内容只写在自由文字里。',
    '',
    '```json',
    '"deliveryGuidance": {',
    '  "interfaces": "公开接口或边界上不能变的东西",',
    '  "algorithm": "算法或实现路径上的硬约束",',
    '  "edgeInputs": "必须处理的边界输入",',
    '  "failureBranches": "失败时走哪条分支或怎么停",',
    '  "order": "执行顺序", "ownership": "资源所有权",',
    '  "invariants": "不变量", "counterexamples": "反例",',
    '  "measurement": "测量条件"',
    '}',
    '```',
    '',
    '- 只写这次设计能负责的字段，每个值都是非空字符串；不认识的字段、空值或 `null` 会整份退回。',
    '- `goal`、`constraints`、`done` 由 Slice 交付、验收和写区记录给出，不用在这里重复；这里的同名字段只补记录没有给出的空缺。',
    '- 中档需要 `interfaces`、`algorithm`、`edgeInputs`、`failureBranches`；高档还需要 `order`、`ownership`、`invariants`、`counterexamples`、`measurement`。',
    ''
  ]
}

/**
 * The `design.json` shape and field rules. The empty-scope rule belongs to a P4 Slice whose code
 * extension list is empty: nothing may change there, so the usual "scope must not be empty" line
 * would contradict the stop the same task book asks for. A Git workspace is never limited by that
 * list, so it always gets the normal non-empty rule.
 * @param module - the module document
 * @param slice - the Slice record
 * @param codeExtensions - the configured extension list
 * @param options - `{ deliveryV2 }`: only a real V2 delivery Slice gets the structured guidance field
 */
function designJsonLines(module, slice, codeExtensions, { deliveryV2 = false } = {}) {
  const noCodeFileMayChange = isP4Slice(module, slice) && extensionText(codeExtensions) === null
  const scopeRule = noCodeFileMayChange
    ? '- 这次配置不允许改任何代码文件，所以这份设计稿只用来把配置问题交上去：`scope` 留空数组，不要写任何文件。'
    : '- `scope` 不能为空，每一项都是工作区相对路径，不能用绝对路径，不能有 `..`。'
  return [
    '## 9. design.json 的格式',
    '',
    '```json',
    '{',
    '  "focus": "plugin-dev",',
    '  "focusReason": "……",',
    '  "risk": "low 或 medium 或 high",',
    '  "split": { "needed": false, "parts": [] },',
    '  "reviewTier": "high 或 standard 或 light（可选，按第 8 节的判据定档）",',
    '  "scope": ["lib/example/", "test/example.test.js"],',
    '  "risks": ["……？"],',
    '  "verification": { "commands": ["npm test"], "manual": ["……"] },',
    '  "questions": [ { "text": "……", "suggestion": "……" } ],',
    '  "requirements": [ { "id": "REQ-1", "when": "……", "expected": "……",',
    '                    "never": "……", "frozen": [ { "path": "lib/z.js" } ] } ]',
    '}',
    '```',
    '',
    '- `focus`、`focusReason`、`risk`、`split.needed`、`scope`、`risks`、`verification` 必填。',
    '- 要分段做时，`split.parts` 按顺序每段一句话，最多 26 段；不分段就留空数组。',
    '- `risk` 只能是 low、medium、high（低、中、高）。',
    scopeRule,
    '- `risks` 不能为空，每条写成审查时要回答的问题。',
    '- `verification.commands` 和 `verification.manual` 是字符串数组，可以是空数组。',
    '- `questions` 是数组，可以是空数组；每一项的 `text` 必填，`suggestion` 建议写。',
    '- `reviewTier` 可选，只能是 high、standard 或 light；按第 8 节的判据定档，实测改动触及公开接口、头文件或共享布局时只升不降。',
    '',
    ...designerRequirementLines(),
    ...(deliveryV2 === true ? designerDeliveryGuidanceLines() : [])
  ]
}

/** Name of the workspace a Slice works in, for the P4 sections of the task books. */
function workspaceOf(module, slice) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  return isPlainObject(workspaces[slice?.workspace]) ? workspaces[slice.workspace] : {}
}

/** Whether the Slice works in a P4 workspace. */
function isP4Slice(module, slice) {
  return workspaceOf(module, slice).vcs === 'p4'
}

/**
 * The code-file extensions a P4 workspace may change. An empty list is a real setting — nothing may
 * change — so only a missing list falls back to the default extensions; the check that judges the
 * P4 files reads exactly this list.
 * @param codeExtensions - the configured extension list
 * @returns the extensions to show in a task book
 */
function extensionList(codeExtensions) {
  return Array.isArray(codeExtensions)
    ? codeExtensions.map((value) => String(value))
    : DEFAULT_P4_CODE_EXTENSIONS
}

/** The extension list as one readable phrase, or null when the list allows nothing at all. */
function extensionText(codeExtensions) {
  const extensions = extensionList(codeExtensions)
  return extensions.length === 0 ? null : extensions.join('、')
}

/** The paragraph a Designer needs when the Slice works in a P4 workspace, or nothing. */
function designerP4Lines(module, slice, codeExtensions) {
  if (!isP4Slice(module, slice)) return []
  const extensions = extensionText(codeExtensions)
  if (extensions === null) {
    // An empty extension list means no code file may change at all. `slice-start` stops and asks the
    // user before it writes this task book, so the stop contract has to be the only instruction here;
    // nothing may ask for a scope at the same time.
    return [
      '这个 Slice 在 P4 工作区，但模块没有允许修改的代码扩展名（配置里的代码扩展名是空列表）。',
      '这种情况插件在 `slice-start` 就会停下问用户，不会派 Designer；如果你是在别处直接读到这份任务书，',
      '说明配置还没解决：不要开始设计，不要改工作区，把这个配置问题直接回给 Lead 就行。',
      '`design.json` 的 `scope` 留空数组，`questions` 里写清「代码扩展名是空的，要放开哪些扩展名」。',
      ''
    ]
  }
  return [
    '这个 Slice 在 P4 工作区：`scope` 只能写代码目录或代码文件（扩展名：',
    `${extensions}），不要写 \`Assets/\` 这种整个资源目录；`,
    '场景、预制体、材质、贴图等资产不能改，需要的话写进「需要用户决定的问题」。',
    ''
  ]
}

/**
 * The P4 rules section of a Tasker task book, or nothing when the Slice is not in a P4 workspace.
 * Controlled books keep the old fixed module-changelist contract; ordinary native books only require
 * that changed files are checked out to P4 (any pending changelist or default) and never reopen a file.
 */
function taskerP4Lines(module, slice, moduleCl, codeExtensions, { controlled = false } = {}) {
  if (!isP4Slice(module, slice)) return []
  const extensions = extensionText(codeExtensions)
  if (extensions === null) {
    // Nothing may change, so this section must not hand out any `p4 edit` / `p4 add` command.
    return [
      '## P4 规则',
      '',
      '- 这个模块没有允许修改的代码扩展名（配置里的代码扩展名是空列表）：什么都不要改，也不要在 P4 里 check out 任何文件。',
      '- 把要改的文件和这件事写进 `contractQuestions`，交付后停下，等 Lead 问过用户再继续。',
      ''
    ]
  }
  if (controlled !== true) {
    return [
      '## P4 规则',
      '',
      '- 插件不要求固定的 CL，也不新建或改写 CL；只要改动文件已经在 P4 里 check out（任意 pending CL 或 default）即可。',
      '- 改文件前先 `p4 opened <文件>`：已经开在某个 pending CL 中的，直接改、保持原 CL、不要 reopen/迁移；开在 default 的直接改。',
      '- 未打开的文件：已有文件用 `p4 edit <文件>`，新文件用 `p4 add <文件> <文件>.meta`。',
      '  如果 Lead 或用户指定了沿用某个 CL，就加 `-c <CL>`；没有指定时，若本片范围内已有文件开在同一个旧 CL，新文件也加入那个旧 CL；没有旧 CL 就进 default。',
      '- 新建代码文件或文件夹：等 Unity 生成 `.meta` 后 `p4 add <文件> <文件>.meta`，新文件夹连同 `<文件夹>.meta`；',
      '  没有 Unity 时不要手写 `.meta` 和 GUID，在 `report.issues` 里写明哪些还没生成。',
      `- 只能 check out 这些扩展名的文件和它们的 \`.meta\`：${extensions}。`,
      '  场景和资产一律不改、不 check out，需要改的写进 `assetRequests`。',
      '- 不能去掉只读属性来改文件，也不能用 `git apply` 往没 check out 的文件上打补丁。',
      '- 不要执行 `p4 submit`、`p4 shelve`、`p4 sync`、`p4 change`、`p4 revert`、`p4 delete`：提交与回退由用户决定。',
      ''
    ]
  }
  const cl = Number.isInteger(moduleCl) ? String(moduleCl) : '（还没建，先问 Lead）'
  return [
    '## P4 规则',
    '',
    `- 模块 CL：\`${cl}\`。改代码文件前先 \`p4 opened <文件>\`：已经开在别的 CL（不是 \`${cl}\`、也不是 default）的`,
    '  文件不要改，把文件和 CL 号写进 `contractQuestions` 后交付停下。',
    `- 改已有代码文件：\`p4 edit -c ${cl} <文件>\`；删除：\`p4 delete -c ${cl} <文件> <文件>.meta\`。`,
    `- 新建代码文件或文件夹：等 Unity 生成 \`.meta\` 后 \`p4 add -c ${cl} <文件> <文件>.meta\`，新文件夹连同 \`<文件夹>.meta\`；`,
    '  没有 Unity 时不要手写 `.meta` 和 GUID，在 `report.issues` 里写明哪些还没生成。',
    `- 只能 check out 这些扩展名的文件和它们的 \`.meta\`：${extensions}。`,
    '  场景和资产一律不改、不 check out，需要改的写进 `assetRequests`。',
    '- 不能去掉只读属性来改文件，也不能用 `git apply` 往没 check out 的文件上打补丁。',
    `- 误 check out 的只能用 \`p4 revert -a -c ${cl} <文件>\`（\`-a\` 只撤没改过的）；开到 default 的用`,
    `  \`p4 reopen -c ${cl} <文件>\` 挪过来。禁止 \`p4 submit\`、\`p4 shelve\`、\`p4 sync\`、\`p4 change\`、不带 \`-a\` 的 \`p4 revert\`。`,
    ''
  ]
}

/**
 * The placeholder a built-in child copies the fingerprint of its task book into. The child does not
 * hash the task book itself: the plugin already wrote the value on the last line of the file.
 */
const TASK_BOOK_SHA_PLACEHOLDER = '<本任务书末尾「任务书指纹」那一行的值>'

/** A byte fingerprint the child computes from the artifact it wrote, never from the task book. */
const ARTIFACT_SHA_PLACEHOLDER = '<这个文件的真实字节按 SHA-256 算出的前 12 位小写十六进制>'

/** The sentence that keeps every word of explanation out of the reply itself. */
const RECEIPT_ONLY_RULE = '散文只写在 summary 字段里，不要在 JSON 外面写解释，也不要用代码围栏包起来。'

/**
 * The delivery-receipt notice every built-in child book carries: DSH only delivers a completion notice
 * to a resident direct parent, so an idle Lead may miss it. The child hands the exact final receipt to
 * its direct parent with `send_message` first; external books never include this rule.
 */
const PARENT_RECEIPT_NOTICE_RULE = '- 完成交付、返回最终回执之前，先 `list_agents` 找到直接父级（派发你的 Lead），再用 `send_message` 把最终回执原文发给它，然后才返回最终回执；父级可能正空闲，这条消息会唤醒它。只发最终回执这一次，不要提前发中途消息（Reviewer 仍以「审查没走完不发中途消息」为准）。'

/**
 * The destination a controlled delivery writes its principal artifact to, phrased the way the book has
 * to name it at issuance: the attempt number does not exist yet, because the Lead registers the dispatch
 * after reading the book, and registration is what generates the per-attempt destination. Naming the old
 * fixed path instead would tell the child to write where the registration does not look.
 */
const CONTROLLED_PATH_TEXT = '派发消息里「原件目的地」的绝对路径（delivery-attempt register 返回的 artifactPath）'

/** The same destination as the receipt placeholder the child copies into `artifactPath`. */
const CONTROLLED_ARTIFACT_PLACEHOLDER = '<派发消息里「原件目的地」的绝对路径（delivery-attempt register 返回的 artifactPath）>'

/** The one note every controlled book carries about the destination it must not use. */
const CONTROLLED_DESTINATION_NOTE = '- 这一片走受控交付：原件目的地由 delivery-attempt register 决定（见派发消息里的「原件目的地」），'
  + '不要写旧默认结果路径，也不要写到别的地方。\n'
  + '- 受控模式下：成功 write 到本轮原件目的地后，工具返回的下一段上下文会给出该文件真实字节的 artifactSha12（SHA-256 前 12 位小写）；'
  + '把它原样填进最终回执 JSON 的 artifactSha12，不要自行估算、用脚本计算或用任务书指纹；没有收到就停下说明，不能编造。'

/**
 * Render the closing section of a built-in task book: the one JSON object the child replies with.
 * The field names are the ones `receipt.js` verifies, so a reply copied from here is accepted as it
 * stands once the placeholders are filled in.
 * @param options - `{ heading, leadLine, fields, notes }`
 * @returns the lines of the section
 */
function receiptReplyLines({ heading, leadLine, fields, notes = [] }) {
  return [
    heading,
    '',
    leadLine,
    '',
    JSON.stringify(fields),
    '',
    ...notes
  ]
}

/**
 * The receipt the built-in Designer replies with. The artifact follows the mode: a standard design
 * hands over `design.md` and `design.json`, a compact A2 design only `design.json`, an outline only
 * `outline.json`, and a single-pass Auto dispatch whichever file it decided on after naming the mode.
 * @param options - `{ designMd, designJson, outlinePath, brief }`
 * @returns the section lines
 */
function designerReplyLines({ designMd, designJson, outlinePath, brief, controlled = false } = {}) {
  const heading = '## 11. 最后只回复'
  const destination = controlled ? CONTROLLED_ARTIFACT_PLACEHOLDER : ''
  const destinationText = controlled ? CONTROLLED_PATH_TEXT : ''
  const controlledNote = controlled ? [CONTROLLED_DESTINATION_NOTE] : []
  if (brief?.kind === 'compact') {
    return receiptReplyLines({
      heading,
      leadLine: controlled
        ? `把精简设计写到 ${destinationText}，最后回复只放下面这一个 JSON 对象，`
        : `把精简设计写进 \`${designJson}\`，最后回复只放下面这一个 JSON 对象，`
        + '照抄格式、把尖括号里的值换成真的；'
        + RECEIPT_ONLY_RULE,
      fields: {
        status: 'ok',
        role: 'designer',
        artifactPath: controlled ? destination : designJson,
        artifactSha12: ARTIFACT_SHA_PLACEHOLDER,
        summary: '<一句话说明你交付了什么；问题写进 design.json 的 questions，不要只写在 summary 里>',
        questions: ['<要用户拍板的问题；没有就写空数组 []>'],
        taskBookSha12: TASK_BOOK_SHA_PLACEHOLDER
      },
      notes: [
        '- 不要写 designPath 和 designMdSha12：A2 没有设计稿正文，写了这两个字段反而核对不上。',
        '- status 只能写 ok 或 blocked；被范围、契约或代码扩展名卡住时写 blocked，并省掉 artifactPath 和 artifactSha12。',
        controlled
          ? '- artifactSha12 是原件目的地里那份精简设计的字节指纹，不是任务书指纹；taskBookSha12 才是任务书指纹。'
          : '- artifactSha12 是 design.json 的字节指纹，不是任务书指纹；taskBookSha12 才是任务书指纹。',
        '- questions 的条数必须和 design.json 里的 questions 一致；没有就写空数组。',
        ...controlledNote
      ]
    })
  }
  if (brief?.kind === 'outline') {
    return receiptReplyLines({
      heading,
      leadLine: controlled
        ? `把大纲写到 ${destinationText}，最后回复只放下面这一个 JSON 对象，`
        : `把大纲写进 \`${outlinePath}\`，最后回复只放下面这一个 JSON 对象，`
        + '照抄格式、把尖括号里的值换成真的；'
        + RECEIPT_ONLY_RULE,
      fields: {
        status: 'ok',
        role: 'designer',
        artifactPath: controlled ? destination : outlinePath,
        artifactSha12: ARTIFACT_SHA_PLACEHOLDER,
        summary: '<一句话说明你建议分几片、按什么顺序做>',
        taskBookSha12: TASK_BOOK_SHA_PLACEHOLDER
      },
      notes: [
        '- 不要写 designPath 和 designMdSha12：C 模式只交大纲，不交设计稿正文。',
        '- status 只能写 ok 或 blocked；被契约或工作区卡住时写 blocked，并省掉 artifactPath 和 artifactSha12。',
        controlled
          ? '- artifactSha12 是原件目的地里那份大纲的字节指纹，不是任务书指纹；taskBookSha12 才是任务书指纹。'
          : '- artifactSha12 是 outline.json 的字节指纹，不是任务书指纹；taskBookSha12 才是任务书指纹。',
        ...controlledNote
      ]
    })
  }
  if (brief?.kind === 'decision') {
    return receiptReplyLines({
      heading,
      leadLine: controlled
        ? `按你选定的模式写进 ${destinationText}（不论 A2、B 还是 C，都写这一个文件），`
        : `按你选定的模式写进设计文件（A2/B 写 \`${designJson}\`，C 写 \`${outlinePath}\`），`
        + '最后回复只放下面这一个 JSON 对象，照抄格式、把尖括号里的值换成真的；'
        + RECEIPT_ONLY_RULE,
      fields: {
        status: 'ok',
        role: 'designer',
        artifactPath: controlled
          ? destination
          : '<你实际写的那一份的绝对路径：design.json 或 outline.json>',
        artifactSha12: ARTIFACT_SHA_PLACEHOLDER,
        summary: '<先说这次选了哪个模式（A2/B/C）和理由，再说交付了什么>',
        questions: ['<要用户拍板的问题；没有就写空数组 []>'],
        taskBookSha12: TASK_BOOK_SHA_PLACEHOLDER
      },
      notes: [
        controlled
          ? '- 选了 A2：只把精简设计写进原件目的地，不要写 designPath 和 designMdSha12。'
          : '- 选了 A2：只写 design.json，不要写 designPath 和 designMdSha12。',
        controlled
          ? `- 选了 B：写 \`${designMd}\`，再把设计 JSON 写进原件目的地，并在回执里同时写 designPath 和 designMdSha12（两项必须同时出现）。`
          : '- 选了 B：写 design.md 和 design.json，并在回执里同时写 designPath 和 designMdSha12（两项必须同时出现）。',
        controlled
          ? '- 选了 C：只把阶段大纲 JSON 写进原件目的地；artifactPath 指它，不要写 designPath 和 designMdSha12。'
          : '- 选了 C：只写 outline.json；artifactPath 指它，不要写 designPath 和 designMdSha12。',
        '- status 只能写 ok 或 blocked；被范围、契约或代码扩展名卡住时写 blocked，并省掉 artifactPath 和 artifactSha12。',
        '- artifactSha12 是你实际那一份产物的字节指纹，不是任务书指纹；taskBookSha12 才是任务书指纹。',
        ...controlledNote
      ]
    })
  }
  return receiptReplyLines({
    heading,
    leadLine: controlled
      ? `产物写进 \`${designMd}\` 和 ${destinationText}，最后回复只放下面这一个 JSON 对象，`
      : `产物写进 \`${designMd}\` 和 \`${designJson}\`，最后回复只放下面这一个 JSON 对象，`
      + '照抄格式、把尖括号里的值换成真的；'
      + RECEIPT_ONLY_RULE,
    fields: {
      status: 'ok',
      role: 'designer',
      artifactPath: controlled ? destination : designJson,
      artifactSha12: ARTIFACT_SHA_PLACEHOLDER,
      designPath: designMd,
      designMdSha12: ARTIFACT_SHA_PLACEHOLDER,
      summary: '<一句话说明你交付了什么；问题写进 questions，不要只写在 summary 里>',
      questions: ['<要用户拍板的问题；没有就写空数组 []>'],
      taskBookSha12: TASK_BOOK_SHA_PLACEHOLDER
    },
    notes: [
      '- status 只能写 ok 或 blocked；被范围、契约或代码扩展名卡住时写 blocked，并省掉 artifactPath 和 artifactSha12。',
      controlled
        ? '- artifactSha12 是原件目的地里那份设计 JSON 的字节指纹，designMdSha12 是 design.md 的字节指纹，都不是任务书指纹；taskBookSha12 才是任务书指纹。'
        : '- artifactSha12 是 design.json 的字节指纹，designMdSha12 是 design.md 的字节指纹，都不是任务书指纹；taskBookSha12 才是任务书指纹。',
      '- questions 的条数必须和 design.json 里的 questions 一致。',
      ...controlledNote
    ]
  })
}

/** The receipt the built-in Tasker replies with, in the implementation round and in a fix round. */
function taskerReplyLines(heading, deliveryPath, controlled = false) {
  return receiptReplyLines({
    heading,
    leadLine: controlled
      ? `交付文件写到 ${CONTROLLED_PATH_TEXT}，最后回复只放下面这一个 JSON 对象，`
      : `交付文件写进 \`${deliveryPath}\`，最后回复只放下面这一个 JSON 对象，`
      + '照抄格式、把尖括号里的值换成真的；'
      + RECEIPT_ONLY_RULE,
    fields: {
      status: 'ok',
      role: 'tasker',
      artifactPath: controlled ? CONTROLLED_ARTIFACT_PLACEHOLDER : deliveryPath,
      artifactSha12: ARTIFACT_SHA_PLACEHOLDER,
      summary: '<一句话说明改了什么、自测跑成什么样>',
      questions: [],
      taskBookSha12: TASK_BOOK_SHA_PLACEHOLDER
    },
    notes: [
      '- status 只能写 ok 或 blocked；被范围、契约或资产卡住就写 blocked，并把原因写进交付文件的 scopeRequests、contractQuestions 或 assetRequests。',
      '- questions 的条数必须和交付文件里的 contractQuestions 一致；没有就写空数组 []。',
      '- artifactSha12 是交付文件的字节指纹，不是任务书指纹；taskBookSha12 才是任务书指纹。',
      ...(controlled ? [CONTROLLED_DESTINATION_NOTE] : [])
    ]
  })
}

/** The receipt the built-in Reviewer replies with: the result file plus an index of its findings. */
function reviewerReplyLines(resultPath, controlled = false) {
  return receiptReplyLines({
    heading: '## 7. 最后只回复',
    leadLine: controlled
      ? `结果文件写到 ${CONTROLLED_PATH_TEXT}，最后回复只放下面这一个 JSON 对象，`
      : `结果文件写进 \`${resultPath}\`，最后回复只放下面这一个 JSON 对象，`
      + '照抄格式、把尖括号里的值换成真的；'
      + RECEIPT_ONLY_RULE,
    fields: {
      status: 'ok',
      role: 'reviewer',
      artifactPath: controlled ? CONTROLLED_ARTIFACT_PLACEHOLDER : resultPath,
      artifactSha12: ARTIFACT_SHA_PLACEHOLDER,
      summary: '<一句话说明这一轮审出了什么>',
      findings: [{ severity: 'red', category: 'bug', file: 'lib/x.js', line: 42 }],
      taskBookSha12: TASK_BOOK_SHA_PLACEHOLDER
    },
    notes: [
      '- status 只能写 ok 或 blocked；看不清、超出本轮探索上限时照常写 ok，把「查了什么、还缺什么」写进结果文件的 unverifiable；blocked 只留给材料包或任务书本身读不到、无法开始审查的情况。',
      '- findings 只放索引：条数和 red、yellow、green 各级数量必须与结果文件的 findings 完全一致，不要把 issue、evidence、triggerPath 的正文抄进来。',
      '- artifactSha12 是结果文件的字节指纹，不是任务书指纹；taskBookSha12 才是任务书指纹。',
      ...(controlled ? [CONTROLLED_DESTINATION_NOTE] : [])
    ]
  })
}

/**
 * The diagram standard line of a Designer task book: the file the user configured when the caller
 * resolved one, the shipped default otherwise.
 * @param pluginRoot - the plugin directory
 * @param standardPaths - optional `{ diagrams }` resolved with `resolveDocPath`
 * @returns one Markdown bullet
 */
function diagramStandardLine(pluginRoot, standardPaths) {
  const resolved = standardOf(standardPaths?.diagrams)
  const path = resolved.path === ''
    ? `${String(pluginRoot ?? '')}/docs/diagrams/standard.md`
    : resolved.path
  return `- ${path}（要画图时的规矩）${resolved.missing ? '（缺失，请报告这个路径）' : ''}`
}

/** The code-writing standard a Reviewer judges architecture, performance and delivery against. */
const CODE_STANDARD_PATH = 'docs/coding/standard.md'

/**
 * The general delivery rules a Tasker follows: what may go into the change, who orders the patch
 * sections and how the delivery JSON is filled. Where the code is placed is not here any more: that
 * split moved to the language standards below, so one document cannot read as a rule for every language.
 */
const DELIVERY_STANDARD_PATH = 'docs/patch-delivery/standard.md'

/**
 * Resolve the language standards one Slice or one review round hits. The rules in force and the files
 * the step touches come from the caller, so the task books, the Reviewer books and the review package
 * name the same files; a caller that hands over no rules gets null, and the books then only keep the
 * generic standards they always had. The root falls back to this installation, so a language standard is
 * always an absolute path that can be probed; a relative one would only be checked against the working
 * directory of whatever process rendered the book.
 * @param options - `{ profiles, files, pluginRoot }`; `files` is the concrete scope or the patch files
 * @returns the `resolveProfiles` result, or null when no rules were handed over
 */
function languageProfilesOf({ profiles, files, pluginRoot } = {}) {
  if (!Array.isArray(profiles) || profiles.length === 0) return null
  return resolveProfiles({
    files: Array.isArray(files) ? files : [],
    profiles,
    pluginRoot: resolvedPluginRootOf(pluginRoot)
  })
}

/**
 * The language standards a Reviewer book names. The rule set the action resolved for the files this
 * round really changed wins, because it treats a suffix-less changed file (`Makefile`) as a file rather
 * than a directory; a caller without that rule set falls back to a review-mode resolution of the same
 * files, which keeps the file-versus-directory reading right.
 * @param options - `{ inlineRules, profiles, files, pluginRoot }`
 * @returns the `resolveProfiles` result, or null when the caller handed over no rules
 */
function reviewLanguageProfilesOf({ inlineRules, profiles, files, pluginRoot } = {}) {
  const resolved = inlineRules === null || typeof inlineRules !== 'object' ? null : inlineRules.profileResult
  if (resolved !== null && typeof resolved === 'object' && Array.isArray(resolved.standards)) return resolved
  if (!Array.isArray(profiles) || profiles.length === 0) return null
  return resolveProfiles({
    patchFiles: Array.isArray(files) ? files : [],
    profiles,
    pluginRoot: resolvedPluginRootOf(pluginRoot),
    mode: 'review'
  })
}

/** The extensions one standard covers, as inline code; a custom standard that names none says so. */
function standardExtText(standard) {
  const exts = Array.isArray(standard?.exts) ? standard.exts.filter((ext) => ext !== '') : []
  return exts.length === 0 ? '本片改动的文件' : exts.map((ext) => `\`${ext}\``).join('、')
}

/** One language standard as a Tasker reads it: the path, the files it covers and what it demands. */
function languageStandardLine(standard) {
  const files = Array.isArray(standard?.files) ? standard.files : []
  const sample = files.length === 0 ? '' : `，如 \`${files[0]}\``
  const missing = standard?.exists === false ? '（缺失，请报告这个路径）' : ''
  return `- 语言标准 — ${String(standard?.label ?? '')}（适用：${standardExtText(standard)}${sample}）：`
    + `\`${String(standard?.path ?? '')}\`${missing} — ${String(standard?.summary ?? '')}`
}

/**
 * The same standards as a nested list, for the reading list of the two Reviewer books and the review
 * package, which judges by the same files. A Reviewer book lists them as on-demand reading, because the
 * review package already inlines their core rules; the Tasker book still wants them read first.
 * @param profiles - the `resolveProfiles` result of the round
 * @param options - `{ onDemand }`, true when the caller inlined the rules already
 * @returns Markdown lines, possibly none
 */
export function languageStandardLines(profiles, { onDemand = false } = {}) {
  const standards = Array.isArray(profiles?.standards) ? profiles.standards : []
  if (standards.length === 0) return []
  return [
    '- 命中的语言标准（本片改动文件求并集，按文件类型分别判据）：',
    ...standards.map((standard) => {
      const missing = standard?.exists === false ? '（缺失，请报告这个路径）' : ''
      const tail = onDemand
        ? (standard?.builtin === true ? '（核心规则已内联在材料包里）' : '（插件无法内联，必须读）')
        : '，请先读。'
      return `  - ${String(standard?.label ?? '')}（${standardExtText(standard)}）：`
        + `\`${String(standard?.path ?? '')}\`${missing}${tail}`
    })
  ]
}

/** The non-C/C++ languages a boundary sentence has to name, in a fixed order so two rounds read alike. */
function boundaryLanguages(profiles) {
  const list = []
  if (profiles.hasCsharp === true) list.push({ owner: 'C# 文件（`.cs`）', standard: 'csharp.md' })
  if (profiles.hasShader === true) list.push({ owner: 'Shader 文件（`.shader`）', standard: 'shader.md' })
  return list
}

/**
 * The sentence that keeps the C/C++ include order and declaration-order rules off the languages they
 * were never written for. Every combination is covered: C/C++ together with another language gets the
 * split sentence, another language on its own gets the "not your rules" sentence, and a Slice that only
 * touches C/C++ gets nothing, because there the rules simply apply. `hasCsharp` and `hasShader` are also
 * true for a `.cs` or `.shader` file whose rule binds no standard, so a half-configured rule cannot
 * silently turn this boundary off.
 * @param profiles - the resolution, or null when the caller handed over no rules
 * @param options - `{ withDeliveryHint }`, true only for the books whose reader delivers a JSON file
 * @returns one Markdown bullet, or an empty list
 */
function languageBoundaryLines(profiles, { withDeliveryHint = false } = {}) {
  if (profiles === null) return []
  const languages = boundaryLanguages(profiles)
  if (languages.length === 0) return []
  if (profiles.hasCpp === true) {
    const named = languages.map((language) => `${language.owner}按 ${language.standard} 执行`).join('、')
    return ['- 适用边界：include 顺序与声明字典序硬要求（cpp.md）及机械检查只适用于 C/C++ 文件；'
      + `${named}，不适用 include 规则。`]
  }
  const named = languages.map((language) => language.owner).join('、')
  const sentence = `- 适用边界：本片改动的是 ${named}，不适用 C++ 的 include 顺序与声明字典序硬要求。`
  // Only the Tasker fills a delivery JSON, so the reminder about `includeExceptions` stays in its books
  // and never reaches a Reviewer or a Designer, who have no such field to fill.
  return [withDeliveryHint ? `${sentence}交付 JSON 的 \`includeExceptions\` 留空数组 \`[]\` 即可。` : sentence]
}

/**
 * The conditional hint for a Slice whose scope names directories: no extension is known yet, so the
 * language follows the files the Tasker actually creates or edits.
 * @param profiles - the resolution, or null
 * @param root - the plugin directory
 * @returns one Markdown bullet, or an empty list
 */
function directoryScopeLines(profiles, root) {
  const dirs = Array.isArray(profiles?.unresolvedDirs) ? profiles.unresolvedDirs : []
  if (dirs.length === 0) return []
  const where = dirs.length === 1 ? `\`${dirs[0]}\`` : `\`${dirs[0]}\` 等 ${dirs.length} 个目录`
  const base = toSlash(root)
  const paths = STANDARD_KEYS.map((key) => `\`${base}/${BUILTIN_STANDARDS[key].path}\``).join('、')
  return [`- 本片范围里有目录（${where}）：实际新建或修改了 C/C++、C#、Shader 文件时，按对应的语言标准执行（${paths}）。`]
}

/** The three shipped language standards as one compact index, for a design whose files are open. */
function languageIndexLine(root) {
  // The slash form matches the paths `resolveProfiles` hands the books, so one language block reads
  // the same way whether the standard came from a rule or from this index.
  const base = toSlash(root)
  const names = STANDARD_KEYS
    .map((key) => `${BUILTIN_STANDARDS[key].label} \`${base}/${BUILTIN_STANDARDS[key].path}\``)
  return '- 语言专用标准（本片还没定到具体文件；规划文件拆分、头文件与实现划分、`partial` 拆分和公共函数时，按涉及的语言选读）：'
    + `${names.join('；')}。`
}

/** How the Designer books hand over the language standards: the hits, or the index when nothing is fixed. */
function designerLanguageLines(profiles, root) {
  if (root === '') return []
  const standards = Array.isArray(profiles?.standards) ? profiles.standards : []
  if (standards.length === 0) return [languageIndexLine(root)]
  return [...standards.map((standard) => languageStandardLine(standard)), ...languageBoundaryLines(profiles)]
}

/**
 * The note the Designer task books put after the code standard: the sections a design has to answer for.
 */
const DESIGNER_CODE_STANDARD_NOTE = '（第 2–4 节：通用架构原则、架构简洁与复杂度/资源底线；'
  + '设计稿里要写清架构边界、接口契约与性能/安全约束，判据以这份为准）'

/** The trailing note of the design guide both Designer channels read first. */
const DESIGNER_GUIDE_NOTE = '（设计规范、勘察止损、审查定档判据，以及 design.json 和 design 的格式）'

/**
 * The two rules both Designer channels share: what a design owns, and where the code survey stops.
 * They are stated in the role section of both books so the two channels cannot drift apart.
 */
const DESIGNER_ROLE_RULES = [
  '- 架构职责：你负责架构边界、公开接口与数据结构契约、性能预算与热路径边界、'
    + '安全性/内存与资源生命周期/线程红线、具体风险问项与审查定档；不要写伪代码、'
    + '内部私有函数签名和 `file:line` 清单，局部实现细节留给 Tasker 决定。',
  '- 勘察止损：只查与架构决策直接相关的入口接口、头文件或状态定义，够定清边界和契约就停，'
    + '不顺着调用链全仓考古；未知的局部实现细节交给 Tasker 查证，或写进第 8 小节的待决定问题；禁止编造代码事实。'
]

/**
 * The reading list of both Designer task books: the two core files every design reads first, then the
 * references it opens only for the part it is writing. Keeping the mandatory reading short is the
 * point: a large project otherwise pays for a long document load before the first line of the design.
 * @param options - `{ pluginRoot, standardPaths, languageProfiles, root }`
 * @returns the section lines
 */
function designerReadingLines({ pluginRoot, standardPaths, languageProfiles, root }) {
  return [
    '## 7. 必读规范',
    '',
    '核心必读（设计前先读这两份）：',
    ...codeStandardLines(pluginRoot, DESIGNER_CODE_STANDARD_NOTE),
    `- ${String(pluginRoot ?? '')}/docs/module/designer-guide.md${DESIGNER_GUIDE_NOTE}`,
    '',
    '按需查阅（写到那部分再看）：',
    diagramStandardLine(pluginRoot, standardPaths),
    `- ${String(pluginRoot ?? '')}/docs/shared/plain-language.md（给用户看的文字怎么写，不确定措辞时查阅）`,
    ...designerLanguageLines(languageProfiles, root),
    ''
  ]
}

/**
 * Absolute path of the code-writing standard shipped with the plugin, or an empty string when the
 * plugin directory is unknown. Callers that build their own line around the same standard reuse it, so
 * the relative path lives in one place.
 * @param pluginRoot - the plugin directory
 * @returns the absolute path, or ''
 */
export function codeStandardPathOf(pluginRoot) {
  const root = pluginRootOf(pluginRoot)
  return root === '' ? '' : `${root}/${CODE_STANDARD_PATH}`
}

/**
 * The "read this first" line of the code-writing standard, shared by the built-in and the external
 * Reviewer task book and by both Designer task books. The file ships with the plugin, so the line is
 * only dropped when the caller could not name the plugin directory at all; a file that is not there is
 * still named, because that is what lets a child report the path instead of judging on a standard it
 * never saw.
 * @param pluginRoot - the plugin directory
 * @param note - the trailing note that says what the reader has to do with the file
 * @returns the section lines, or an empty list
 */
function codeStandardLines(pluginRoot, note = '（判断架构/性能/交付纪律时以此为准）') {
  const path = codeStandardPathOf(pluginRoot)
  if (path === '') return []
  return [`${standardLine('代码编写标准', path, !existsSync(path))}${note}`]
}

/**
 * Render the standard Designer task book, the book B mode and every module without a stored workflow
 * reads. `modeNote` is empty for the legacy book, so an old module's bytes do not change.
 * @param input - `{ module, slice, pluginRoot, sliceDir, designTaskId, codeExtensions, standardPaths,
 *   profiles, files }`; `standardPaths` is optional and carries `{ diagrams }` already resolved with
 *   `resolveDocPath`, so a configured diagram standard is used instead of the shipped default, and
 *   `profiles`/`files` are the `codeProfiles` rules in force and the files the language standards are
 *   resolved from (the Slice scope, empty while the design is still open)
 * @param options - `{ modeNote }`: extra role lines a managed mode adds
 * @returns the prompt text (the fingerprint block is added when the file is written)
 */
function standardDesignerBook({
  module, slice, pluginRoot, sliceDir, designTaskId, codeExtensions, standardPaths, profiles, files,
  controlled = false, deliveryV2 = false
} = {}, { modeNote = [] } = {}) {
  const designMd = `${String(sliceDir ?? '')}/design.md`
  const designJson = `${String(sliceDir ?? '')}/design.json`
  const taskId = designTaskId === undefined || designTaskId === null ? '（任务板暂时没有给出）' : designTaskId
  const root = String(pluginRoot ?? '').replace(/[\\/]+$/, '')
  const languageProfiles = languageProfilesOf({
    profiles,
    files: Array.isArray(files) ? files : (Array.isArray(slice?.scope) ? slice.scope : []),
    pluginRoot
  })
  return [
    `# Designer 任务书：${slice?.id ?? ''}「${slice?.title ?? ''}」的设计稿`,
    '',
    '## 1. 你的角色和边界',
    '',
    '- 你是这个 Slice 的 Designer，只读，不改工作区里的任何代码。',
    controlled
      ? `- 你写这两个文件：\`${designMd}\`，以及${CONTROLLED_PATH_TEXT}；后者是这次派发专属的设计 JSON，不要写旧默认设计路径。`
      : `- 你只能写这两个文件：\`${designMd}\`、\`${designJson}\`。`,
    '- 不要改工作区，不要派子智能体，不要调用 slice_module 工具。',
    ...DESIGNER_ROLE_RULES,
    ...modeNote,
    '',
    '## 2. 团队任务板',
    '',
    `- 你的任务编号是 \`${taskId}\`。`,
    '- 开工时先用 team_task_get 读出 revision，再用 team_task_update（action: claim，expected_revision 用读到的值）认领。',
    '- 两个文件都写完后，用 team_task_update（action: complete）标记完成。',
    '- 任务板暂时用不了时不要停，照常写设计稿，在最后的回复里说明没认领成功。',
    PARENT_RECEIPT_NOTICE_RULE,
    '',
    ...contractSection(module, slice),
    ...sliceDecisionSection(module, slice),
    '## 5. 这个 Slice 在大纲里的定义',
    '',
    ...sliceDefinitionLines(module, slice),
    ...designerP4Lines(module, slice, codeExtensions),
    '',
    '## 6. 前置 Slice 的报告',
    '',
    ...dependencyReportLines(module, slice),
    '',
    ...designerReadingLines({
      pluginRoot, standardPaths, languageProfiles, root
    }),
    ...designDocTemplateLines(),
    ...designJsonLines(module, slice, codeExtensions, { deliveryV2 }),
    ...forbiddenSection(module, slice, leakExceptionsOf(module)),
    ...designerReplyLines({ designMd, designJson, controlled }),
    '',
    ...planGenerationLines(module),
  ].join('\n')
}

/**
 * Render the standard design task book of an external CLI, the book B mode and every module without a
 * stored workflow reads. It keeps the rules, the material to read and the forbidden numbers of the
 * built-in book, but drops everything about writing files, claiming a task and reporting a path: an
 * external agent can only answer with one JSON object.
 * @param input - `{ module, slice, pluginRoot, sliceDir, codeExtensions, standardPaths, profiles, files }`;
 *   `standardPaths` is optional and carries `{ diagrams }` already resolved with `resolveDocPath`, and
 *   `profiles`/`files` are the `codeProfiles` rules in force and the files the language standards are
 *   resolved from
 * @param options - `{ modeNote }`: extra role lines a managed mode adds
 * @returns the prompt text (the fingerprint block is added when the file is written)
 */
function externalStandardDesignerBook({
  module, slice, pluginRoot, sliceDir, codeExtensions, standardPaths, profiles, files, deliveryV2 = false
} = {}, { modeNote = [] } = {}) {
  const designMd = `${String(sliceDir ?? '')}/design.md`
  const root = String(pluginRoot ?? '').replace(/[\\/]+$/, '')
  const languageProfiles = languageProfilesOf({
    profiles,
    files: Array.isArray(files) ? files : (Array.isArray(slice?.scope) ? slice.scope : []),
    pluginRoot
  })
  return [
    `# Designer 任务书：${slice?.id ?? ''}「${slice?.title ?? ''}」的设计稿（外部只读）`,
    '',
    '## 1. 你的角色和边界',
    '',
    '- 你是这个 Slice 的 Designer，只读：不改工作区里的任何代码，也不写任何文件。',
    '- 不要派子智能体，不要调用 slice_module 工具，也不要认领团队任务。',
    `- 内置 Designer 才把设计稿写到 \`${designMd}\`；你这一次只把内容放进最后的 JSON。`,
    '- 这一次走外部只读通道：宿主负责把回答写盘并签发收件凭据，不走内置角色的路径回执，照最后一节回复就行。',
    ...DESIGNER_ROLE_RULES,
    ...modeNote,
    '',
    ...contractSection(module, slice),
    ...sliceDecisionSection(module, slice),
    '## 5. 这个 Slice 在大纲里的定义',
    '',
    ...sliceDefinitionLines(module, slice),
    ...designerP4Lines(module, slice, codeExtensions),
    '',
    '## 6. 前置 Slice 的报告',
    '',
    ...dependencyReportLines(module, slice),
    '',
    ...designerReadingLines({
      pluginRoot, standardPaths, languageProfiles, root
    }),
    ...designDocTemplateLines(),
    ...designJsonLines(module, slice, codeExtensions, { deliveryV2 }),
    ...forbiddenSection(module, slice, leakExceptionsOf(module)),
    '## 11. 最后只回复一个 JSON 对象',
    '',
    '不要写文件，不要把内容放进别的字段，也不要只回一条路径。整个回答就是这个对象：',
    '',
    '```json',
    '{',
    '  "designMd": "八个小节都在里面的 Markdown 正文",',
    '  "design": { "focus": "plugin-dev", "focusReason": "……", "risk": "medium",',
    '              "reviewTier": "standard", "split": { "needed": false, "parts": [] }, "scope": ["……"],',
    '              "risks": ["……？"], "verification": { "commands": [], "manual": [] }, "questions": [] }',
    '}',
    '```',
    '',
    '`designMd` 是正文本身；`design` 就是上面第 9 节那个对象的内容。',
    '',
    ...planGenerationLines(module),
  ].join('\n')
}

/**
 * Confirmed decisions of one slice, plus the decisions recorded at design confirmation. Both sources go
 * through the one replacement rule `module-doc.js` owns, so a decision a replacement took back can never
 * come back as a requirement; it is named apart with a do-not-execute note instead of disappearing, and
 * the Tasker learns it exists without having to obey it. An added decision the module does not carry yet
 * is judged next to the module decisions: missing from the module is not the same as being replaced, so
 * absence alone never marks anything obsolete.
 * @param module - the module document
 * @param slice - the Slice record
 * @param addedDecisions - decisions recorded when the design was confirmed
 * @returns one line per decision still in force, each with its reason, then one line per decision a
 *   replacement took back, or a placeholder sentence
 */
/**
 * What a book says when the Slice has no decision of its own. The sentence has to name something the
 * reader can actually see: the implementation book is the only one whose section right above is the
 * contract summary, the fix book is read against the implementation book by path, and the review
 * package has neither, so its sentence claims nothing about what lies above it.
 */
const NO_DECISION_TEXT = {
  neutral: '没有适用于本片的已确认决定。',
  impl: '这个 Slice 没有单独的决定，按上面的契约执行。',
  fix: '这个 Slice 没有单独的决定，按实现任务书里的约定执行。'
}

/**
 * Confirmed decisions of one slice, plus the decisions recorded at design confirmation. Both sources go
 * through the one replacement rule `module-doc.js` owns, so a decision a replacement took back can never
 * come back as a requirement; it is named apart with a do-not-execute note instead of disappearing, and
 * the Tasker learns it exists without having to obey it. An added decision the module does not carry yet
 * is judged next to the module decisions: missing from the module is not the same as being replaced, so
 * absence alone never marks anything obsolete.
 * @param module - the module document
 * @param slice - the Slice record
 * @param addedDecisions - decisions recorded when the design was confirmed
 * @param options - `{ scene }`: which book is asking, so the empty sentence only points at a section that
 *   book really carries. `neutral` says nothing about its surroundings and is the safe default
 * @returns one line per decision still in force, each with its reason, then one line per decision a
 *   replacement took back, or a placeholder sentence
 */
export function confirmedDecisionLines(module, slice, addedDecisions, { scene = 'neutral' } = {}) {
  const sliceId = String(slice?.id ?? '')
  const idOf = (decision) => String(decision?.id ?? '')
  const moduleDecisions = (Array.isArray(module?.contract?.decisions) ? module.contract.decisions : [])
    .filter((decision) => isPlainObject(decision))
  const extra = (Array.isArray(addedDecisions) ? addedDecisions : [])
    .filter((decision) => isPlainObject(decision))
  // An added decision the module already carries is read from the module, so the same decision is judged
  // once; the ones the module does not carry yet are judged next to the module decisions, which is the
  // only list that can say whether something replaced them.
  const known = new Set(moduleDecisions.map(idOf))
  const unseen = extra.filter((decision) => !known.has(idOf(decision)))
  const judged = unseen.length === 0 ? module : { contract: { decisions: [...moduleDecisions, ...unseen] } }
  const inForce = new Set(effectiveDecisionsOf(judged, sliceId).map(idOf))
  const byReplaced = replacedByMap(replacedDecisionsOf(judged, sliceId))
  // The module scopes its decisions through `affects`, so one that only names another Slice is none of
  // this book's business; an added decision was handed to this book for this Slice, so it stays.
  const listed = [
    ...moduleDecisions.filter((decision) => inForce.has(idOf(decision)) || byReplaced.has(idOf(decision))),
    ...extra
  ]
  const seen = new Set()
  const unique = listed.filter((decision) => {
    if (seen.has(idOf(decision))) return false
    seen.add(idOf(decision))
    return true
  })
  if (unique.length === 0) return [NO_DECISION_TEXT[scene] ?? NO_DECISION_TEXT.neutral]
  return [
    ...unique
      .filter((decision) => !byReplaced.has(idOf(decision)))
      .map((decision) => `${decisionLineText(decision, byReplaced)}（理由：${String(decision?.reason ?? '')}）`),
    // The voided ones come last, in the same wording the Designer book uses, so no Tasker executes a
    // requirement the user already dropped.
    ...unique
      .filter((decision) => byReplaced.has(idOf(decision)))
      .map((decision) => `- ${decisionIdTextOf(decision)}：已被 ${byReplaced.get(idOf(decision))} 替换，不要执行。`)
  ]
}

/** Stage names a task book names when it explains what the user skipped. */
const SKIPPED_STAGE_TEXT = { build: '编译', test: '测试', check: '机器检查', baseline: '基线快照', implementation: '实现', design: '设计' }

/**
 * One build or test item as a task book lists it.
 * @param kind - `编译` or `测试`
 * @param entry - one `workspace.build` / `workspace.tests` item
 * @returns one Markdown bullet
 */
function commandLine(kind, entry) {
  if (entry?.external === true) {
    return `- ${kind}「${entry?.name ?? ''}」：插件不跑，由 Lead 或用户在检查后编译并登记`
  }
  const timeout = Number.isInteger(entry?.timeoutMinutes) ? entry.timeoutMinutes : 30
  return `- ${kind}「${entry?.name ?? ''}」：\`${entry?.command ?? ''}\`（超时 ${timeout} 分钟）`
}

/** Build and test commands of the workspace, all of them, as the legacy books list them. */
function commandLines(workspace) {
  const build = Array.isArray(workspace?.build) ? workspace.build : []
  const tests = Array.isArray(workspace?.tests) ? workspace.tests : []
  if (build.length === 0 && tests.length === 0) return ['工作区没有配置编译或测试命令。']
  return [
    ...build.map((entry) => commandLine('编译', entry)),
    ...tests.map((entry) => commandLine('测试', entry))
  ]
}

/**
 * The build and test commands a managed round may still run: a skipped stage contributes nothing, and
 * a caller that names the authorised items only gets those. The list never recommends a command the
 * user skipped, which is what keeps one skipped stage from being read as "run everything anyway".
 * @param workspace - the Slice workspace
 * @param options - `{ build, test, names }`; `build`/`test` are false for a skipped stage, `names` is
 *   the authorised command names (null = every configured item of the enabled stages)
 * @returns Markdown bullet lines
 */
function stageCommandLines(workspace, { build = true, test = true, names = null } = {}) {
  const allowed = Array.isArray(names) ? names : null
  const entries = [
    ...(build ? (Array.isArray(workspace?.build) ? workspace.build : []).map((entry) => [entry, '编译']) : []),
    ...(test ? (Array.isArray(workspace?.tests) ? workspace.tests : []).map((entry) => [entry, '测试']) : [])
  ]
  return entries
    .filter(([entry]) => allowed === null || allowed.includes(String(entry?.name ?? '')))
    .map(([entry, kind]) => commandLine(kind, entry))
}

/** Whether the workspace has external items that only the Lead or the user can run. */
function hasExternal(workspace) {
  return [...(Array.isArray(workspace?.build) ? workspace.build : []),
    ...(Array.isArray(workspace?.tests) ? workspace.tests : [])].some((entry) => entry?.external === true)
}

/**
 * The manual checks a design suggested. They are hints for the Tasker, never an authorisation to run a
 * command: a Designer's own command list is not approved evidence, so the book says that in words.
 * @param allowed - `{ manual }` or an array
 * @returns Markdown bullet lines
 */
function manualHintLines(allowed) {
  const manual = Array.isArray(allowed)
    ? []
    : (Array.isArray(allowed?.manual) ? allowed.manual.filter((item) => typeof item === 'string' && item !== '') : [])
  return manual.length === 0
    ? []
    : ['- 设计建议的人工确认（只是提示，不是命令授权）：', ...manual.map((item) => `  - ${item}`)]
}

/**
 * The "this part" section of a split Slice; empty for a Slice that is done in one go.
 * @param part - `{ id, text }` of the part the task book is for
 * @returns the section lines
 */
/**
 * How the agent should retrieve code, for the roles that have to read it. The MCP tool only shows up
 * when the host wired the codegraph server into the agent's tool table, so the hint stays
 * conditional and names the CLI as the fallback.
 * @param root - absolute project root to pass as `projectPath`, or '' when the task book has none
 * @returns Markdown lines
 */
function codegraphHintLines(root) {
  const projectRoot = typeof root === 'string' ? root.replace(/[\\/]+$/, '') : ''
  const target = projectRoot === '' ? '传当前工程的绝对路径' : `传 \`${projectRoot}\``
  return [
    `- 查代码结构和符号优先用 codegraph：工具表里有 \`mcp__codegraph__\` 开头的工具时用 \`codegraph_explore\`（\`projectPath\` ${target}）；没有就用 CLI 的 \`query\`/\`node\`/\`callers\`/\`impact\`。grep 只用于字面量文本。`
  ]
}

function partSection(part, { checkSkipped = false, reviewSkipped = false, wholeSlice = false } = {}) {
  if (wholeSlice) {
    const id = isPlainObject(part) && typeof part.id === 'string' ? part.id : ''
    const rawText = isPlainObject(part) ? String(part.text ?? '') : ''
    const listed = rawText.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    return [
      '## 整片一次实施（whole-slice 整片审查模式）',
      '',
      ...(id === '' ? [] : [`- 流程 part：\`${id}\`（整片只算一个流程 part，预算、修复轮和审查都按整片一次计入）。`]),
      ...(listed.length === 0
        ? []
        : ['- 设计原分的全部工作段（各段都可以并行推进，不再逐段审查）：', ...listed.map((line) => `  - ${line}`)]),
      '- 这一片按整片一次实施、整片一次审查推进：各段可作为并行工作流按文件域推进（执行 Lead 可另派帮手）；'
        + '全部停写后由汇总 Tasker 交一份汇总交付（一个 resultPath），只做一次 check、一次整片 review、一次 report 和一次验收，不再逐段 check / review / 换段。',
      '- 各段共用这一份实现任务书和这一份交付；交付文件里的 requirementEvidence 要覆盖整片全部编号要求，不要只答最后一段。',
      ''
    ]
  }
  if (!isPlainObject(part) || typeof part.id !== 'string' || part.id === '') return []
  const skipped = [checkSkipped ? '机器检查' : '', reviewSkipped ? '审查' : ''].filter((item) => item !== '')
  return [
    '## 本段',
    '',
    `- 这一段是 \`${part.id}\`：${String(part.text ?? '')}`,
    skipped.length === 0
      ? '- 只做这一段；做完交付，检查和审查通过后插件会给你下一段的任务书。'
      : `- 只做这一段；做完交付，${skipped.join('和')}被用户跳过，插件按跳过处理后会给你下一段的任务书。`,
    ''
  ]
}

/**
 * The rules a Tasker has to read: the general delivery rules, what the code itself has to look like
 * (design principles, architecture, performance, section order of the diff, delivery checks), the
 * language standards this Slice hits, and how the words the user reads are written. The delivery
 * document carries no language rules any more: code placement, include order and declaration order are
 * hard requirements only where the hit language standard says so, so breaking one counts as a defect
 * the review has to fix. The section is only written when the plugin directory is known, because a
 * path nobody can open is worse than no path.
 * @param pluginRoot - the plugin directory
 * @param profiles - the `resolveProfiles` result of this Slice, null when no rules were handed over
 * @returns the section lines, or an empty list
 */
function taskerReadingLines(pluginRoot, profiles) {
  const root = pluginRootOf(pluginRoot)
  if (root === '') return []
  const standards = Array.isArray(profiles?.standards) ? profiles.standards : []
  return [
    '## 交付规范（必读）',
    '',
    `- \`${root}/${DELIVERY_STANDARD_PATH}\`：通用交付总则（改动里放什么、patch 文件段谁排、交付 JSON 怎么填）；`
      + '代码放置、include 顺序与文件组织按下面命中的语言标准分流。',
    '  这些是用户的硬要求，违反了算必须修；交付前自己按这份规范过一遍。',
    `- \`${root}/${CODE_STANDARD_PATH}\`：设计原则、架构简洁、性能、diff 段序和交付要求；写代码前读 2–5 节，交付前读 6–8 节。`,
    ...standards.map((standard) => languageStandardLine(standard)),
    ...languageBoundaryLines(profiles, { withDeliveryHint: true }),
    ...directoryScopeLines(profiles, root),
    `- \`${root}/docs/shared/plain-language.md\`：给用户看的文字怎么写。`,
    ''
  ]
}

/**
 * The same standards one line shorter, for a fix round. A fix round often starts long after the design
 * was confirmed, when the implementation task book that carried these paths is no longer in the child's
 * context, so the paths are repeated here instead of only being referred back to; the language
 * standards come along for the same reason, because a fix that loses them is how a C# file ends up
 * being ordered like a C++ one.
 * @param pluginRoot - the plugin directory, defaulting to the one this file ships in
 * @param profiles - the `resolveProfiles` result of this Slice, null when no rules were handed over
 * @returns the section lines, or an empty list
 */
function fixReadingLines(pluginRoot, profiles) {
  const named = pluginRootOf(pluginRoot)
  const root = named === '' ? SELF_PLUGIN_ROOT : named
  if (root === '') return []
  const standards = Array.isArray(profiles?.standards) ? profiles.standards : []
  return [
    `- 代码标准：\`${root}/${CODE_STANDARD_PATH}\`（第 2–5 节写代码时看、第 6–8 节交付前看）；`
      + `交付规范：\`${root}/${DELIVERY_STANDARD_PATH}\`。`,
    ...standards.map((standard) => languageStandardLine(standard)),
    ...languageBoundaryLines(profiles, { withDeliveryHint: true }),
    ...directoryScopeLines(profiles, root)
  ]
}

/** Fields the pure guidance layer reads from a structured guidance object. */
const DELIVERY_GUIDANCE_FIELDS = [
  'goal', 'constraints', 'done', 'interfaces', 'algorithm', 'edgeInputs', 'failureBranches',
  'order', 'ownership', 'invariants', 'counterexamples', 'measurement', 'principle'
]

/**
 * The structured fields a confirmed design may record in its `deliveryGuidance` object.
 *
 * `principle` is not here: the root-cause principle of a same-root retry belongs to the repair
 * records, never to a design written before that failure happened. The other fields are the exact
 * structured carriers the pure guidance layer already reads; validating them at design ingest makes
 * a design record a reachable supplement source (including compact A2 designs) instead of leaving
 * the complex and critical fields reachable only through the construction seam.
 */
export const DELIVERY_GUIDANCE_DESIGN_FIELDS = Object.freeze([
  'goal', 'constraints', 'done', 'interfaces', 'algorithm', 'edgeInputs', 'failureBranches',
  'order', 'ownership', 'invariants', 'counterexamples', 'measurement'
])

function guidanceTextOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function guidanceTextsOf(values) {
  const texts = []
  for (const value of Array.isArray(values) ? values : []) {
    const text = guidanceTextOf(value)
    if (text !== '' && !texts.includes(text)) texts.push(text)
  }
  return texts
}

/**
 * The part locator the trusted guidance seam sees. A caller may pass the part object or its id; when
 * the step itself carries no split (the usual A1/A2 slice), the current part id is the Slice id, so
 * the seam can still bind a supplement to the exact part instead of an empty string.
 * @param part - part object or id from the caller, or null
 * @param slice - the Slice record
 * @returns the non-empty part id for this guidance assessment
 */
function guidancePartIdOf(part, slice) {
  if (typeof part === 'string' && part.trim() !== '') return part.trim()
  if (isPlainObject(part) && typeof part.id === 'string' && part.id.trim() !== '') return part.id.trim()
  const sliceId = String(slice?.id ?? '').trim()
  const parts = Array.isArray(slice?.parts) ? slice.parts : []
  const current = slice?.currentPart
  if (parts.length > 0 && Number.isInteger(current) && current >= 0 && current < parts.length) {
    const id = typeof parts[current]?.id === 'string' ? parts[current].id.trim() : ''
    if (id !== '') return id
  }
  return sliceId
}

/**
 * The frozen policy locator the trusted guidance seam sees. A caller that is about to write a new
 * policy (first start, A2 preflight, risk reissue) passes that policy's id explicitly; otherwise the
 * Slice's current delivery policy is used.
 * @param slice - the Slice record
 * @param policyId - explicit policy id from the caller, or an empty string
 * @returns the policy id for this guidance assessment, or an empty string when there is none
 */
function guidancePolicyIdOf(slice, policyId) {
  const explicit = typeof policyId === 'string' ? policyId.trim() : ''
  if (explicit !== '') return explicit
  const policy = slice?.deliveryV2?.policy
  return isPlainObject(policy) && typeof policy.policyId === 'string' ? policy.policyId.trim() : ''
}

function mergeGuidanceTexts(...groups) {
  const texts = []
  for (const group of groups) {
    for (const item of Array.isArray(group) ? group : [group]) {
      const text = guidanceTextOf(item)
      if (text !== '' && !texts.includes(text)) texts.push(text)
    }
  }
  return texts
}

/** The recorded structured supplement of a design, when its validation kept one. */
function designGuidanceSupplementOf(design) {
  const raw = design?.deliveryGuidance
  if (!isPlainObject(raw)) return {}
  const fields = {}
  for (const key of DELIVERY_GUIDANCE_DESIGN_FIELDS) {
    const text = guidanceTextOf(raw[key])
    if (text !== '') fields[key] = text
  }
  return fields
}

/**
 * The exact guidance facts the task and design records already hold.
 *
 * Only recorded fields are read: the deliverable and acceptance of the Slice, the approved write area
 * and non-goals, frozen boundaries and contract-level requirements, or the fix list and its recorded
 * root-cause packages. A validated `design.deliveryGuidance` object (including a compact A2 design,
 * which design ingest preserves explicitly) fills fields the other records did not carry. Missing
 * fields are left missing so the assessment names them instead of a template standing in for the
 * real guidance.
 * @param options - `{ module, slice, stage, part, scope, fixList }`
 * @returns `{ fields, facts, problems }` with `facts.sameRootRetry` and per-root retry gaps from the
 *   fix records
 */
export function deliveryGuidanceRecordFactsOf({
  module, slice, stage = 'implementation', part = null, scope = [], fixList = []
} = {}) {
  const fields = {}
  const contract = isPlainObject(module?.contract) ? module.contract : {}
  const design = isPlainObject(slice?.design) ? slice.design : null
  const supplement = designGuidanceSupplementOf(design)
  const requirements = Array.isArray(design?.requirements) ? design.requirements : []
  const scopePaths = guidanceTextsOf(Array.isArray(scope) && scope.length > 0 ? scope : slice?.scope)
  const frozenBoundaries = []
  const frozenPaths = []
  for (const requirement of requirements) {
    for (const frozen of Array.isArray(requirement?.frozen) ? requirement.frozen : []) {
      if (!isPlainObject(frozen)) continue
      const boundary = guidanceTextOf(frozen.boundary)
      if (boundary !== '' && !frozenBoundaries.includes(boundary)) frozenBoundaries.push(boundary)
      const path = guidanceTextOf(frozen.path)
      if (path !== '' && !frozenPaths.includes(path)) frozenPaths.push(path)
    }
  }
  const constraintParts = []
  if (scopePaths.length > 0) constraintParts.push(`只改 ${scopePaths.join('、')}`)
  if (frozenPaths.length > 0) constraintParts.push(`不碰 ${frozenPaths.join('、')}`)
  const nonGoals = guidanceTextsOf(contract.nonGoals)
  if (nonGoals.length > 0) {
    const nonGoalText = nonGoals.join('；')
    constraintParts.push(/^(?:不做|不要|不碰|禁止|勿)/.test(nonGoalText) ? nonGoalText : `不做 ${nonGoalText}`)
  }
  if (constraintParts.length > 0) fields.constraints = constraintParts.join('；')
  if (frozenBoundaries.length > 0) fields.interfaces = frozenBoundaries.join('；')
  const edgeInputs = guidanceTextsOf(requirements.map((requirement) => requirement?.when))
  if (edgeInputs.length > 0) fields.edgeInputs = edgeInputs.join('；')
  const invariants = guidanceTextsOf(requirements.map((requirement) => requirement?.expected))
  if (invariants.length > 0) fields.invariants = invariants.join('；')
  const requirementCounterexamples = guidanceTextsOf(requirements.map((requirement) => requirement?.never))
  if (requirementCounterexamples.length > 0) fields.counterexamples = requirementCounterexamples.join('；')
  if (stage === 'fix') {
    const issues = (Array.isArray(fixList) ? fixList : []).filter((issue) => isPlainObject(issue))
    const ids = issues.map((issue) => guidanceTextOf(issue.id)).filter((id) => id !== '')
    const issueTexts = guidanceTextsOf(issues.map((issue) => issue.issue))
    if (ids.length > 0) {
      fields.goal = `修复本轮问题 ${ids.join('、')}${issueTexts.length > 0 ? `：${issueTexts.join('；')}` : ''}`
      fields.done = `逐条答复 ${ids.join('、')} 并附证据，检查通过`
    }
    // A structured design supplement fills the gaps the fix records themselves do not speak to
    // (interfaces, order, ownership, measurement, ...); the current repair records below still win for
    // the fields they directly describe, because they are about this very failed attempt.
    for (const key of DELIVERY_GUIDANCE_DESIGN_FIELDS) {
      if (fields[key] === undefined && supplement[key] !== undefined) fields[key] = supplement[key]
    }
    const retry = retryGuidanceOf(issues)
    const fixFacts = fixGuidanceFactsOf(issues)
    if (fixFacts.algorithm !== undefined) fields.algorithm = fixFacts.algorithm
    if (fixFacts.failureBranches !== undefined) fields.failureBranches = fixFacts.failureBranches
    if (fixFacts.edgeInputs !== undefined) {
      const merged = mergeGuidanceTexts(fields.edgeInputs, fixFacts.edgeInputs)
      if (merged.length > 0) fields.edgeInputs = merged.join('；')
    }
    if (typeof retry.fields.principle === 'string' && retry.fields.principle !== '') {
      fields.principle = retry.fields.principle
    }
    if (typeof retry.fields.counterexamples === 'string' && retry.fields.counterexamples !== '') {
      fields.counterexamples = fields.counterexamples === undefined
        ? retry.fields.counterexamples
        : `${fields.counterexamples}；${retry.fields.counterexamples}`
    }
    return { fields, facts: retry.facts, problems: retry.problems }
  }
  const delivers = guidanceTextOf(slice?.delivers) || guidanceTextOf(slice?.title)
  const partText = guidanceTextOf(part?.text)
  if (delivers !== '') fields.goal = partText !== '' ? `${delivers}（本段：${partText}）` : delivers
  const acceptance = guidanceTextsOf(slice?.acceptance)
  if (acceptance.length > 0) fields.done = acceptance.join('；')
  // The design record is a reachable supplement: its validated structured fields fill whatever the
  // deliverable, acceptance, scope and requirements did not already provide. Recorded task facts are
  // never overwritten by it.
  for (const key of DELIVERY_GUIDANCE_DESIGN_FIELDS) {
    if (fields[key] === undefined && supplement[key] !== undefined) fields[key] = supplement[key]
  }
  return { fields, facts: { sameRootRetry: false }, problems: [] }
}

/**
 * The fix facts a repair record itself carries: the current minimal solution (or its principle when
 * no solution text was recorded), the concrete failure branches and the failing inputs. Tools and
 * patches stay out; only the recorded structured answers are read.
 * @param issues - the fix list entries
 * @returns `{ algorithm?, failureBranches?, edgeInputs? }`
 */
function fixGuidanceFactsOf(issues) {
  const algorithms = []
  const failureBranches = []
  const edgeInputs = []
  for (const issue of issues) {
    const repair = latestRepairOf(issue)
    const method = guidanceTextOf(repair?.solution) || guidanceTextOf(repair?.principle)
    if (method !== '' && !algorithms.includes(method)) algorithms.push(method)
    const condition = failureConditionTextOf(issue?.failureCondition)
    if (condition !== '' && !failureBranches.includes(condition)) failureBranches.push(condition)
    const whyNotClosed = guidanceTextOf(issue?.whyNotClosed)
    if (whyNotClosed !== '' && !failureBranches.includes(whyNotClosed)) failureBranches.push(whyNotClosed)
    const when = guidanceTextOf(issue?.failureCondition?.when)
    if (when !== '' && !edgeInputs.includes(when)) edgeInputs.push(when)
  }
  return {
    ...(algorithms.length > 0 ? { algorithm: algorithms.join('；') } : {}),
    ...(failureBranches.length > 0 ? { failureBranches: failureBranches.join('；') } : {}),
    ...(edgeInputs.length > 0 ? { edgeInputs: edgeInputs.join('；') } : {})
  }
}

/**
 * The recorded retry facts of one fix list: whether any issue continues an earlier root, the
 * Reviewer's root-cause principle and the concrete failure conditions or cases that counter it.
 *
 * A batch may carry several independent roots at once. The aggregate fields still feed the pure
 * layer, but each root that continues an earlier failure has to bring its own recorded principle and
 * counterexample: one root's fields never cover another root. Missing per-root facts are reported
 * separately so the refusal names the root that really lacks them.
 * @param issues - the fix list entries
 * @returns `{ fields, facts, problems }` for the guidance input
 */
function retryGuidanceOf(issues) {
  let sameRootRetry = false
  const principles = []
  const counterexamples = []
  const byId = new Map()
  for (const issue of issues) {
    const id = guidanceTextOf(issue?.id)
    if (id !== '' && !byId.has(id)) byId.set(id, issue)
  }
  const rootKeyOf = (issue, index) => {
    let current = issue
    const seen = new Set()
    while (current !== undefined && current !== null && isPlainObject(current)) {
      const currentId = guidanceTextOf(current.id)
      if (currentId !== '' && seen.has(currentId)) break
      if (currentId !== '') seen.add(currentId)
      const continues = guidanceTextOf(current.continues)
      if (continues === '') return currentId !== '' ? currentId : `#${index + 1}`
      const next = byId.get(continues)
      if (next === undefined) return continues
      current = next
    }
    return guidanceTextOf(issue?.id) || `#${index + 1}`
  }
  const groups = new Map()
  for (const issue of issues) {
    const repair = latestRepairOf(issue)
    const continues = guidanceTextOf(issue?.continues)
    const executed = Array.isArray(issue?.executedRepairs) ? issue.executedRepairs.length : 0
    const retry = continues !== '' || executed > 0 || repair?.origin === 'same'
    if (retry) sameRootRetry = true
    const index = issues.indexOf(issue)
    const rootKey = rootKeyOf(issue, index)
    const group = groups.get(rootKey) ?? { key: rootKey, retry: false, issues: [] }
    group.retry = group.retry || retry
    group.issues.push(issue)
    groups.set(rootKey, group)
    const principle = guidanceTextOf(repair?.principle)
    if (principle !== '' && !principles.includes(principle)) principles.push(principle)
    const condition = failureConditionTextOf(issue?.failureCondition)
    if (condition !== '' && !counterexamples.includes(condition)) counterexamples.push(condition)
    const whyNotClosed = guidanceTextOf(issue?.whyNotClosed)
    if (whyNotClosed !== '' && !counterexamples.includes(whyNotClosed)) counterexamples.push(whyNotClosed)
    for (const item of Array.isArray(repair?.cases) ? repair.cases : []) {
      const text = repairCaseTextOf(item)
      if (text !== '' && !counterexamples.includes(text)) counterexamples.push(text)
    }
  }
  const problems = []
  for (const group of groups.values()) {
    if (!group.retry) continue
    const groupPrinciples = []
    const groupCounterexamples = []
    for (const issue of group.issues) {
      const repair = latestRepairOf(issue)
      const principle = guidanceTextOf(repair?.principle)
      if (principle !== '' && !groupPrinciples.includes(principle)) groupPrinciples.push(principle)
      const condition = failureConditionTextOf(issue?.failureCondition)
      if (condition !== '' && !groupCounterexamples.includes(condition)) groupCounterexamples.push(condition)
      const whyNotClosed = guidanceTextOf(issue?.whyNotClosed)
      if (whyNotClosed !== '' && !groupCounterexamples.includes(whyNotClosed)) groupCounterexamples.push(whyNotClosed)
      for (const item of Array.isArray(repair?.cases) ? repair.cases : []) {
        const text = repairCaseTextOf(item)
        if (text !== '' && !groupCounterexamples.includes(text)) groupCounterexamples.push(text)
      }
    }
    const ids = group.issues.map((issue) => guidanceTextOf(issue?.id)).filter((id) => id !== '')
    const where = `（根 ${group.key}${ids.length === 0 ? '' : `；问题 ${ids.join('、')}`}）`
    if (groupPrinciples.length === 0) problems.push(`同根再失败缺少指导字段「原理」${where}`)
    if (groupCounterexamples.length === 0) problems.push(`同根再失败缺少指导字段「反例」${where}`)
  }
  const fields = {}
  if (principles.length > 0) fields.principle = principles.join('；')
  if (counterexamples.length > 0) fields.counterexamples = counterexamples.join('；')
  return { fields, facts: { sameRootRetry }, problems }
}

/**
 * Judge the minimum guidance of one Tasker dispatch from the recorded facts plus the trusted
 * construction seam, and hand the result to the pure guidance layer.
 *
 * The recorded facts win over the seam for every field they hold, so an injected answer can only fill
 * missing structured fields or add verified stop/retry facts; it cannot lower the frozen policy risk,
 * rewrite the write area or erase a recorded retry. Missing fields stay missing and are named by the
 * assessment.
 * @param options - `{ context, module, slice, moduleDir, stage, part, round, policyId, policyRisk,
 *   impactRisk, scope, fixList, overBudget, authorizationDigest }`; `stage` is `implementation`, `fix`, `next-part` or
 *   `recovery`; the
 *   action context's trusted `deliveryGuidance` seam answers `{ guidance?, facts? }`, where
 *   `facts.blocked` carries `{ blocker, checkedEvidence, openQuestion }`. The seam receives the
 *   locator `{ moduleDir, moduleId, module, planGeneration, stage, sliceId, partId, round, policyId,
 *   policyRisk, impactRisk, scope, fixIds, authorizationDigest }`, so an approved supplement can be bound to this module,
 *   plan generation, Slice, step, part/round and frozen policy instead of being borrowed across
 *   modules, plans, slices, steps or policies.
 * @returns the `assessDeliveryGuidance` result
 */
export function assessDeliveryGuidanceFor({
  context, module, slice, moduleDir = '', stage = 'implementation', part = null, round = null,
  policyId = '', policyRisk, impactRisk = '', scope = [], fixList = [], overBudget = false,
  authorizationDigest = ''
} = {}) {
  const record = deliveryGuidanceRecordFactsOf({ module, slice, stage, part, scope, fixList })
  const seam = context?.deliveryGuidance
  const moduleName = guidanceTextOf(module?.module)
  const trustedModuleDir = guidanceTextOf(moduleDir)
  const seamFacts = {
    moduleDir: trustedModuleDir,
    moduleId: moduleName || (trustedModuleDir === '' ? '' : basename(toSlash(trustedModuleDir))),
    module: moduleName,
    planGeneration: Number.isInteger(module?.planGeneration) ? module.planGeneration : 1,
    stage,
    sliceId: String(slice?.id ?? ''),
    partId: guidancePartIdOf(part, slice),
    round: Number.isInteger(round) ? round : null,
    policyId: guidancePolicyIdOf(slice, policyId),
    policyRisk: typeof policyRisk === 'string' ? policyRisk : '',
    impactRisk: typeof impactRisk === 'string' ? impactRisk : '',
    scope: guidanceTextsOf(scope),
    fixIds: (Array.isArray(fixList) ? fixList : [])
      .map((issue) => guidanceTextOf(issue?.id)).filter((id) => id !== ''),
    authorizationDigest: guidanceTextOf(authorizationDigest)
  }
  let supplied = {}
  if (typeof seam === 'function') {
    try {
      const answer = seam(structuredClone(seamFacts))
      if (isPlainObject(answer)) supplied = answer
    } catch {
      supplied = {}
    }
  }
  const seamGuidance = isPlainObject(supplied.guidance) ? supplied.guidance : {}
  const seamSituation = isPlainObject(supplied.facts) ? supplied.facts : {}
  const guidance = {}
  for (const key of DELIVERY_GUIDANCE_FIELDS) {
    const recorded = guidanceTextOf(record.fields[key])
    const trusted = guidanceTextOf(seamGuidance[key])
    const value = recorded !== '' ? recorded : trusted
    if (value !== '') guidance[key] = value
  }
  const blocked = seamSituation.blocked === true || isPlainObject(seamSituation.blocked)
    ? seamSituation.blocked
    : false
  const facts = {
    blocked,
    sameRootRetry: record.facts.sameRootRetry === true || seamSituation.sameRootRetry === true,
    overBudget: overBudget === true || seamSituation.overBudget === true,
    noSafeStep: seamSituation.noSafeStep === true
  }
  const assessment = assessDeliveryGuidance({ policyRisk, impactRisk, guidance, facts })
  const rootProblems = Array.isArray(record.problems) ? record.problems : []
  if (rootProblems.length === 0) return assessment
  const rootFields = new Set(rootProblems.map((problem) => {
    const match = /「([^」]+)」/.exec(String(problem ?? ''))
    return match === null ? '' : match[1]
  }).filter((field) => field !== ''))
  // The pure layer reports the same missing retry fields in aggregate; when the per-root check already
  // names the roots, keep the specific sentences and drop the duplicate generic ones.
  const kept = (Array.isArray(assessment.problems) ? assessment.problems : []).filter((problem) => {
    if (!String(problem).startsWith('同根再失败缺少指导字段')) return true
    return ![...rootFields].some((field) => String(problem).includes(`「${field}」`))
  })
  return {
    ...assessment,
    ok: false,
    text: '',
    problems: [...rootProblems, ...kept]
  }
}

/**
 * The refusal sentence for one failed guidance assessment: it names the missing fields or the stop
 * reason and says plainly that no task book, module write or dispatch was made.
 * @param assessment - the `assessDeliveryGuidance` result
 * @param options - `{ action, sliceId }` for the sentence
 * @returns the Chinese message, or an empty string when the assessment passed
 */
export function deliveryGuidanceProblemOf(assessment, { action = '', sliceId = '' } = {}) {
  if (assessment?.ok === true) return ''
  const problems = (Array.isArray(assessment?.problems) ? assessment.problems : [])
    .filter((item) => typeof item === 'string' && item.trim() !== '')
  const detail = problems.length > 0 ? problems.join('；') : '指导核对没有通过'
  const prefix = String(sliceId ?? '') !== '' ? `${sliceId} ` : ''
  const where = String(action ?? '') !== '' ? `（${action}）` : ''
  return `${prefix}这一轮的最低指导还不达标${where}：没有写任务书、没有改模块、也没有派发；${detail}。`
    + '先按上面的缺项或停止原因处理，再重新调用。'
}

/**
 * The short guidance section both Tasker task books share. It only appears when the caller assessed
 * minimum guidance; the legacy two-generation flows never pass one.
 * @param minimumGuidance - the `assessDeliveryGuidance.text` paragraph
 * @returns Markdown lines, empty when nothing was assessed
 */
function minimumGuidanceSectionLines(minimumGuidance) {
  const text = guidanceTextOf(minimumGuidance)
  if (text === '') return []
  return [
    '## 最低指导',
    '',
    text,
    '',
    '这份最低指导只补判断、约束和验证方向；批准的命令、规则来源和写区仍以冻结记录与任务书为准。',
    ''
  ]
}

/** Collapse one recorded value into a short single-line fragment for the front brief. */
function briefTextOf(value, max = 200) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (text === '' || max <= 0 || text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

/** Merge recorded fragments from the task facts and the structured design supplement. */
function briefMergedTextOf(fields, supplement, key, max = 200) {
  const parts = []
  for (const value of [fields?.[key], supplement?.[key]]) {
    const text = briefTextOf(value, max)
    if (text !== '' && !parts.includes(text)) parts.push(text)
  }
  return parts.join('；')
}

/** The command entries a brief may name, filtered exactly like the verification section below. */
function briefCommandEntriesOf(workspace, { build = true, test = true, names = null } = {}) {
  const allowed = Array.isArray(names) ? names : null
  const entries = []
  for (const [kind, list] of [['编译', build ? workspace?.build : []], ['测试', test ? workspace?.tests : []]]) {
    for (const entry of Array.isArray(list) ? list : []) {
      if (!isPlainObject(entry)) continue
      const name = String(entry.name ?? '')
      if (allowed !== null && !allowed.includes(name)) continue
      entries.push({ kind, name, external: entry.external === true })
    }
  }
  return entries
}

/** The short verification instruction of the front brief; skipped stages never leak commands or pass claims. */
function briefVerificationTextOf({
  workspace, managed, buildSkipped = false, testSkipped = false, checkSkipped = false, authorisedNames = null
} = {}) {
  const skipped = [buildSkipped ? '编译' : '', testSkipped ? '测试' : ''].filter((item) => item !== '')
  if (checkSkipped) {
    return '机器检查阶段被用户跳过：可以自行做最小自测，但结果只写 selfCheck，不算检查证据'
      + `${skipped.length > 0 ? `；${skipped.join('和')}阶段也被跳过，不要声称通过` : ''}。`
  }
  const entries = briefCommandEntriesOf(workspace, {
    build: !buildSkipped, test: !testSkipped, names: managed ? authorisedNames : null
  })
  const runnable = entries.filter((entry) => !entry.external)
  const external = entries.filter((entry) => entry.external)
  const parts = []
  if (runnable.length > 0) {
    parts.push(`只跑和本次改动直接相关的最小项（${runnable.map((entry) => `${entry.kind}「${entry.name}」`).join('、')}；完整命令见下方验证节）`)
  }
  if (external.length > 0) {
    parts.push(`外部项（${external.map((entry) => `${entry.kind}「${entry.name}」`).join('、')}）由 Lead 或用户执行`)
  }
  const prefix = skipped.length > 0 ? `${skipped.join('和')}阶段被用户跳过：不要运行对应命令，也不要声称通过；` : ''
  if (parts.length === 0) {
    return `${prefix}工作区没有配置可用的编译或测试命令：不要编造验证命令，把实际做过的核对写进 selfCheck。`
  }
  return `${prefix}${parts.join('；')}；把实际命令和结果写进 selfCheck，没跑不要写通过。`
}

/** The fix brief verifies the frozen cases and the root cause only; it never names a full suite. */
function briefFixVerificationTextOf({
  buildSkipped = false, testSkipped = false, checkSkipped = false
} = {}) {
  const skipped = [buildSkipped ? '编译' : '', testSkipped ? '测试' : ''].filter((item) => item !== '')
  const limit = '验证以未跳过的测试/检查阶段和本轮授权命令为限（有冻结用例则按清单）；'
    + '用户跳过或未授权就不运行，不要重复跑已通过的模块测试'
  if (checkSkipped) {
    return `机器检查阶段被用户跳过：${limit}；可以自行做最小复现，但结果只写 selfCheck，不算检查证据`
      + `${skipped.length > 0 ? `；${skipped.join('和')}阶段也被跳过，不要声称通过` : ''}。`
  }
  const prefix = skipped.length > 0 ? `${skipped.join('和')}阶段被用户跳过：不要运行对应命令，也不要声称通过；` : ''
  return `${prefix}先复现再改；${limit}；把实际命令和结果写进 selfCheck，没跑不要写通过。`
}

/**
 * The short, concrete execution brief at the front of both Tasker books.
 *
 * It only reuses recorded facts - the Slice, the current part, design, scope, verification, the fix list
 * and the assessed minimum guidance fields - and never fills a missing fact with a placeholder. The full
 * contract stays in the sections below; this block is a short index for a low-cost Tasker, not a second
 * copy of the book and never an input to the guidance assessment.
 * @param options - `{ module, slice, stage, part, scope, workspace, managed, buildSkipped, testSkipped,
 *   checkSkipped, authorisedNames, implementationSkipped, fixList, deliveredText, resultPath, controlled,
 *   design, numbered }`
 * @returns Markdown lines
 */
function executionBriefLines({
  module, slice, stage = 'implementation', part = null, scope = [], workspace = {},
  managed = false, buildSkipped = false, testSkipped = false, checkSkipped = false,
  authorisedNames = null, implementationSkipped = false, fixList = [],
  deliveredText = '', resultPath = '', controlled = false, design = null, numbered = false
} = {}) {
  const lines = ['## 执行指令（先看这里）', '']
  if (stage === 'implementation' && implementationSkipped) {
    lines.push('- 本片实现按人工实施（用户跳过 Tasker 派发）：不要改工作区，不要运行验证，也不要写交付文件；'
      + '这份任务书只作规范参考，由用户自己动手。', '')
    return lines
  }
  lines.push('- 执行纪律：只做下面目标和验收覆盖的最小改动，不顺手重构、不新增无关配置/防御/测试/探针；'
    + '默认不写注释，只有不写会误解的外部约束才写一句，不写复述代码、分隔线或变更说明。')
  const facts = deliveryGuidanceRecordFactsOf({ module, slice, stage, part, scope, fixList })
  const fields = isPlainObject(facts?.fields) ? facts.fields : {}
  const supplement = stage === 'implementation' ? designGuidanceSupplementOf(design) : {}
  if (stage === 'fix') {
    const issues = (Array.isArray(fixList) ? fixList : []).filter((issue) => isPlainObject(issue))
    const ids = issues.map((issue) => briefTextOf(issue.id, 40)).filter((id) => id !== '')
    if (issues.length === 0) {
      lines.push('- 目标：本轮问题清单没有条目；先向 Lead 核对要修什么，不要自行扩大范围。')
    } else {
      const goal = briefTextOf(fields.goal, 240)
      lines.push(`- 目标：${goal === '' ? `修复 ${ids.join('、')}` : goal}`)
      const places = issues.slice(0, 3).map((issue) => {
        const file = briefTextOf(issue.file, 100)
        if (file === '') return ''
        return `${briefTextOf(issue.id, 30) || '问题'} ${file}${Number.isInteger(issue.line) ? `:${issue.line}` : ''}`
      }).filter((item) => item !== '')
      if (places.length > 0) lines.push(`- 先看位置：${places.join('；')}`)
    }
    const constraints = briefTextOf(fields.constraints, 260)
    lines.push(constraints === ''
      ? '- 改哪里：范围未给出：先向 Lead 报缺范围，不要自行扩大。'
      : `- 范围与禁止：${constraints}`)
    const first = issues[0] ?? null
    const repairIssue = issues.find((issue) => latestRepairOf(issue) !== null) ?? first
    const repair = repairIssue === null ? null : latestRepairOf(repairIssue)
    if (repair === null) {
      lines.push('- 根因：问题清单没有给根因包；先按现象和证据复现，拿不准就把问题写进交付文件，不要猜着改。')
    } else {
      const cause = [briefTextOf(repair.cause, 180), briefTextOf(repair.principle, 180)]
        .filter((item) => item !== '').join('；')
      lines.push(`- 根因（Reviewer 根因包）：${cause === '' ? '根因包没有写清原因：先复现核对，不要猜。' : cause}`)
      const evidence = briefTextOf(
        counterEvidenceOf(repairIssue) || repairIssue?.evidence || failureConditionTextOf(repairIssue?.failureCondition), 220
      )
      lines.push(evidence === ''
        ? '- Reviewer 证据 / 先复现：问题清单没有给可复现证据；先做最小复现，缺决定性事实先报 Lead，不要猜。'
        : `- Reviewer 证据 / 先复现：${evidence}`)
      const solution = briefTextOf(repair.solution, 220)
      const principle = briefTextOf(repair.principle, 180)
      const suggestion = briefTextOf(repairIssue?.fix, 180)
      if (solution !== '') lines.push(`- 最小修法（Reviewer 根因包）：${solution}`)
      else if (principle !== '') lines.push(`- 最小修法（Reviewer 根因原则）：${principle}`)
      else if (suggestion !== '') lines.push(`- 最小修法（问题清单建议）：${suggestion}`)
      else lines.push('- 最小修法：没有给最小修法；先复现并确认根因，只改根因指向的行为，不扩大范围。')
      const cases = Array.isArray(repair.cases) ? repair.cases.filter((item) => isPlainObject(item)) : []
      if (cases.length > 0) {
        const shown = cases.slice(0, 2).map((item) => repairCaseTextOf(item)).join('；')
        lines.push(`- 冻结用例：共 ${cases.length} 条，核对 ${shown}${cases.length > 2 ? ' 等' : ''}；输入、期望和测试名都不能改；`
          + '只在测试/检查阶段未被跳过且命令已获授权时运行，跳过或未授权就不运行，不要重复跑已通过的模块测试。')
      }
    }
    lines.push(`- 最小验证：${briefFixVerificationTextOf({ buildSkipped, testSkipped, checkSkipped })}`)
    const target = controlled ? CONTROLLED_PATH_TEXT : `\`${String(resultPath ?? '')}\``
    lines.push(`- 返回：交付文件写入 ${target}，字段按「交付」节（replies 覆盖 ${ids.length > 0 ? ids.join('、') : '本轮问题清单'}）；`
      + '最后仅按末节回执模板返回 JSON，不重复字段表。')
    lines.push('- 何时停：修不动、根因不成立、需要改范围外文件或改契约时，先停下，在交付文件里写清 Reviewer 证据和最小问题给 Lead；'
      + '不要猜、不要自行扩大范围或改变口径、不要循环试错。', '')
    return lines
  }
  const goal = briefTextOf(fields.goal, 220)
  lines.push(`- 目标：${goal === '' ? '已确认记录没有写要交付什么；先向 Lead 确认，不要自行扩大。' : goal}`)
  const constraints = briefTextOf(fields.constraints, 260)
  lines.push(constraints === ''
    ? '- 改哪里：范围未给出：先向 Lead 报缺范围，不要自行扩大。'
    : `- 范围与禁止：${constraints}`)
  const guidance = briefTextOf(design?.guidance, 220)
  if (guidance !== '') lines.push(`- 设计指导：${guidance}`)
  const hardIds = (Array.isArray(design?.requirements) ? design.requirements : [])
    .map((item) => briefTextOf(item?.id, 24)).filter((id) => id !== '')
  if (numbered && hardIds.length > 0) {
    lines.push(`- 必须逐条满足：${hardIds.join('、')}；每条按第 6 节「什么时候 / 期望结果 / 不能出现 / 不能动的」执行，`
      + '交付时逐条给 requirementEvidence。')
  }
  const methodParts = []
  const order = briefTextOf(fields.order, 160)
  const interfaces = briefMergedTextOf(fields, supplement, 'interfaces', 180)
  const algorithm = briefMergedTextOf(fields, supplement, 'algorithm', 180)
  if (order !== '') methodParts.push(`顺序：${order}`)
  if (interfaces !== '') methodParts.push(`接口：${interfaces}`)
  if (algorithm !== '') methodParts.push(`做法：${algorithm}`)
  lines.push(methodParts.length === 0
    ? '- 顺序 / 输入输出：没有额外规定；按设计稿给的最少改动实现，不借机重构，拿不准先问 Lead。'
    : `- 顺序 / 输入输出：${methodParts.join('；')}`)
  const edge = briefMergedTextOf(fields, supplement, 'edgeInputs', 180)
  if (edge !== '') lines.push(`- 边界输入：${edge}`)
  const invariants = briefMergedTextOf(fields, supplement, 'invariants', 180)
  if (invariants !== '') lines.push(`- 保持不变的约束：${invariants}`)
  const counter = briefMergedTextOf(fields, supplement, 'counterexamples', 200)
  if (counter !== '') lines.push(`- 反例 / 不要这样做：${counter}`)
  const acceptance = briefTextOf(fields.done, 220)
  const acceptanceItems = guidanceTextsOf(slice?.acceptance)
  if (acceptanceItems.length > 0) {
    lines.push('- 验收 / 正例：')
    lines.push(...acceptanceItems.map((item) => `  - ${item}`))
  } else {
    lines.push(`- 验收 / 正例：${acceptance === '' ? '已确认记录没有写验收；先向 Lead 确认可判定的验收。' : acceptance}`)
  }
  lines.push(`- 最小验证：${briefVerificationTextOf({ workspace, managed, buildSkipped, testSkipped, checkSkipped, authorisedNames })}`)
  lines.push(`- 返回：交付文件写入 ${deliveredText}，字段按「交付」节${numbered ? '（含 requirementEvidence）' : ''}；`
    + '最后仅按末节回执模板返回 JSON，不重复字段表。')
  lines.push('- 何时停：需要改范围外文件或改契约时，先不要改，写进交付文件的 scopeRequests / contractQuestions 并停下；'
    + '缺决定性事实或需求仍不清楚时先写出缺什么、已核到的证据和最小问题给 Lead；'
    + '不要猜、不要自行扩大范围或改变口径、不要循环试错。', '')
  return lines
}

/**
 * Render the Tasker task book.
 * @param input - `{ module, slice, moduleDir, sliceDir, implTaskId, addedDecisions, userQuote, asOf,
 *   resultPath, part, moduleCl, codeExtensions, pluginRoot, profiles, files }`; `part` is the part this
 *   task book is for (split Slices only), `moduleCl` the fixed changelist of a strict P4 workspace
 *   (shown only in controlled books),
 *   `codeExtensions` its code extensions, `pluginRoot` the plugin directory the delivery rules are read
 *   from, `profiles` the `codeProfiles` rules in force and `files` the files the standards are resolved
 *   from (the Slice scope when the patch does not exist yet)
 * @param controlled - `true` keeps the old controlled-delivery P4 rules that require the fixed module
 *   changelist; the default ordinary native flow uses the relaxed P4 rules (any pending changelist or
 *   default, never reopen)
 * @param managed - optional mode fields: `{ workflowMode, skippedStages, paths, manualImplementation,
 *   noBaseline, allowedVerification, reviewTier }`; when the Slice belongs to a managed workflow the
 *   book states the real verification rules instead of promising a rerun that may not happen. The
 *   stage skips are read from `workflow.skips(module, slice, stage)` rather than from the passed list,
 *   because a consumed `once` record is history and must not remove the stage in a later round.
 * @returns the prompt text (the fingerprint block is added when the file is written)
 */
export function taskerPrompt({
  module, slice, moduleDir, sliceDir, implTaskId, addedDecisions, userQuote, asOf, resultPath, part,
  moduleCl, codeExtensions, pluginRoot, profiles, files, workflowMode, skippedStages, paths,
  manualImplementation, noBaseline, allowedVerification, reviewTier, controlled = false,
  minimumGuidance = '', wholeSlice = false
} = {}) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const workspace = isPlainObject(workspaces[slice?.workspace]) ? workspaces[slice.workspace] : {}
  const snapshotsDir = `${String(moduleDir ?? '').replace(/[\\/]+$/, '')}/.snapshots`
  const taskId = implTaskId === undefined || implTaskId === null ? '（任务板暂时没有给出）' : implTaskId
  const delivered = resultPath ?? `${String(sliceDir ?? '')}/results/${slice?.id ?? ''}-impl.json`
  // A controlled dispatch names the destination the registration generates instead of a fixed path: the
  // book is written before there is an attempt number, so it can only point at what the dispatch message
  // will name. Writing the old fixed path here would order the child to write where nothing looks.
  const deliveredText = controlled ? CONTROLLED_PATH_TEXT : `\`${delivered}\``
  const asOfText = typeof asOf === 'string' && asOf !== '' ? asOf : '还没有决定'
  const quote = typeof userQuote === 'string' && userQuote.trim() !== '' ? userQuote : '（没有记录原话）'
  const managed = managedWorkflowOf(workflowMode) || managedWorkflowOf(module?.workflow)
  // The caller may be confirming the design right now: before the state write its Slice record still
  // lacks reviewMode/parts/reviewDeferred, so the explicit `wholeSlice` flag is the one truth here and
  // a Slice record that already carries the mode keeps working the same way.
  const whole = wholeSlice === true || isWholeSlice(slice)
  const partCount = partCountOf(slice)
  const partIndex = whole ? Math.max(partCount, 1) : partIndexOf(slice)
  // The real policy, not a copy of a list: a consumed `once` skip is history, so only
  // `workflow.skips` answers for the occurrence that is due next. This is what keeps one skip from
  // silently removing the same stage from a later round's book.
  const designSkipped = stageIsSkipped(module, slice, 'design')
  const baselineSkipped = stageIsSkipped(module, slice, 'baseline')
  const buildSkipped = stageIsSkipped(module, slice, 'build')
  const testSkipped = stageIsSkipped(module, slice, 'test')
  const checkSkipped = stageIsSkipped(module, slice, 'check')
  const implementationSkipped = manualImplementation === true || slice?.manualImplementation === true
    || stageIsSkipped(module, slice, 'implementation')
  const baselineMissing = noBaseline === true || baselineSkipped
  const design = isPlainObject(slice?.design) ? slice.design : null
  // A1 and a skipped design hand the implementation its range directly: the Slice scope when the
  // caller already stored it, the paths the user named otherwise.
  const pathScope = (Array.isArray(paths) ? paths : [])
    .filter((item) => typeof item === 'string' && item.trim() !== '')
  const scope = Array.isArray(slice?.scope) && slice.scope.length > 0
    ? slice.scope
    : pathScope
  // The design names the files this Slice will touch, so the standards are resolved from the scope;
  // the caller may hand over the patch files instead once they exist.
  const languageProfiles = languageProfilesOf({
    profiles,
    files: Array.isArray(files) && files.length > 0 ? files : scope,
    pluginRoot
  })
  // A Slice whose design came in through an external dispatch keeps that design under the dispatch
  // directory; the fixed path below is the built-in one and is only right when nothing was accepted.
  const designMdPath = typeof design?.md === 'string' && design.md !== ''
    ? design.md
    : `${String(sliceDir ?? '')}/design.md`
  const designJsonPath = typeof design?.json === 'string' && design.json !== ''
    ? design.json
    : `${String(sliceDir ?? '')}/design.json`
  const designHasMd = design !== null && typeof design.md === 'string' && design.md !== ''
  // A path the state points at is not proof the file is there: a book may never order a Tasker to open
  // a file nobody can read, so the wording follows the files on disk.
  const designMdExists = designHasMd && existsSync(designMdPath)
  const designJsonExists = existsSync(designJsonPath)
  // Only names the workspace really configures count as authorised; a command a Designer wrote down is a
  // suggestion, never permission to run it.
  const authorisedNames = Array.isArray(allowedVerification)
    ? allowedVerification.filter((item) => typeof item === 'string' && item !== '')
    : (Array.isArray(allowedVerification?.commands)
      ? allowedVerification.commands.filter((item) => typeof item === 'string' && item !== '')
      : null)
  const decisionText = confirmedDecisionLines(module, slice, addedDecisions, { scene: 'impl' })
  // A design that closed the numbered requirements adds nothing here: no section, no delivery field and
  // no renumbered heading. An opened one gains a single section, so the numbering follows the content
  // instead of leaving a gap.
  const requirements = Array.isArray(slice?.design?.requirements) ? slice.design.requirements : []
  const numbered = requirements.length > 0
  let section = 5
  const nextHeading = (title) => {
    section += 1
    return `## ${section}. ${title}`
  }
  return [
    `# Tasker 任务书：${slice?.id ?? ''}「${slice?.title ?? ''}」的实现`,
    '',
    ...executionBriefLines({
      module,
      slice,
      stage: 'implementation',
      part,
      scope: scope.length > 0 ? scope : pathScope,
      workspace,
      managed,
      buildSkipped,
      testSkipped,
      checkSkipped,
      authorisedNames,
      implementationSkipped,
      deliveredText,
      controlled,
      design,
      numbered
    }),
    ...partSection(part, {
      checkSkipped,
      reviewSkipped: stageIsSkipped(module, slice, 'review'),
      wholeSlice: whole
    }),
    ...minimumGuidanceSectionLines(minimumGuidance),
    '## 1. 你的角色和权限',
    '',
    '- 你是唯一能改工作区的角色。',
    `- 工作区根目录：\`${workspace.root ?? ''}\`。`,
    '- 只能改这些路径（工作区相对路径）：',
    ...(scope.length === 0 ? ['  - （设计稿没有给出范围，先问 Lead）'] : scope.map((item) => `  - \`${item}\``)),
    ...(baselineSkipped
      ? ['- 基线阶段被用户跳过：这次没有基线快照，检查按当前工作区的真实差异收集材料，不会回滚你的改动；不要在一个改动里夹带别的文件。']
      : baselineMissing
        ? ['- 这次没有基线快照：检查按当前工作区的真实差异收集材料，不会回滚你的改动；不要在一个改动里夹带别的文件。']
        : []),
    ...(implementationSkipped
      ? ['- 本片实现按人工实施（用户跳过 Tasker 派发）：这份任务书只作规范参考；看到它不要改工作区，由用户自己动手。']
      : []),
    ...(typeof reviewTier === 'string' && reviewTier !== ''
      ? [`- 本片审查档位是 \`${reviewTier}\`：它只影响审查投入，不限制你的实现范围。`]
      : []),
    `- 不要碰 \`${snapshotsDir}\`，不要调用 slice_module 工具。`,
    '- 禁止 git commit、git stash、git checkout --、git reset、git clean；',
    '  不要改动或撤销不是你做的改动。改动留在工作区，由用户自己提交。',
    ...codegraphHintLines(workspace.root),
    '',
    ...taskerP4Lines(module, slice, moduleCl, codeExtensions, { controlled }),
    ...taskerReadingLines(pluginRoot, languageProfiles),
    '## 2. 团队任务板',
    '',
    `- 你的任务编号是 \`${taskId}\`。`,
    '- 开工时先用 team_task_get 读出 revision，再用 team_task_update（action: claim，expected_revision 用读到的值）认领。',
    '- 交付前用 team_task_update（action: complete）标记完成。',
    '- 任务板暂时用不了时不要停，照常实现，在最后的回复里说明没认领成功。',
    PARENT_RECEIPT_NOTICE_RULE,
    '',
    `## 3. 契约摘要（截至 ${asOfText}）`,
    '',
    `目标：${String(module?.contract?.goal ?? '（没有写）')}`,
    '',
    '非目标：',
    ...bulletLines(module?.contract?.nonGoals, '（没有）'),
    '',
    '## 4. 这个 Slice 已确认的决定',
    '',
    ...decisionText,
    '',
    '你确认设计时的原话：',
    '',
    `> ${quote}`,
    '',
    '## 5. 设计稿',
    '',
    ...(designSkipped || (design === null && managed)
      ? [
        '这次没有设计稿（设计阶段被用户跳过，或按 A1 直接实现）：不要去找 design.md。',
        '按第 4 节的决定、第 1 节的实现范围和第 3 节的验收实现；范围不清楚就先问 Lead，不要自行扩大。',
        ...(pathScope.length > 0
          ? ['用户直接指定的实现范围（工作区相对路径）：', ...pathScope.map((item) => `- \`${item}\``), '']
          : [])
      ]
      : design === null
        ? [
          '这次没有设计稿可以打开：设计文件不在工作区。',
          '按第 4 节的决定、第 1 节的实现范围和第 3 节的验收实现；不要假装读过设计稿，把缺稿情况写进 summary 和 contractQuestions。',
          ''
        ]
        : designMdExists
          ? [`先完整读一遍 \`${designMdPath}\`；设计稿是唯一实现依据。`, '']
          : designJsonExists
            ? [
              `设计稿正文文件不在工作区（路径上没有 \`${designMdPath}\`）；先读 \`${designJsonPath}\`，按里面的 scope、guidance 和 risks 实现，并把缺正文的情况写进 summary。`,
              ''
            ]
            : [
              '设计稿文件不在工作区：`design.md` 和 `design.json` 都读不到。',
              '按第 4 节的决定、第 1 节的实现范围和第 3 节的验收实现；不要假装读过设计稿，把缺稿情况写进 summary 和 contractQuestions。',
              ''
            ]),
    ...(numbered
      ? [
        nextHeading('这次必须逐条举证的要求'),
        '',
        ...taskerRequirementLines({
          requirements,
          examples: slice?.requirementExamples,
          partIndex,
          partCount,
          wholeSlice: whole
        })
      ]
      : []),
    nextHeading('需要改范围外的文件时'),
    '',
    '先不要改。把路径和理由写进交付文件的 `scopeRequests`，交付后停下。',
    '',
    nextHeading('需要改契约时'),
    '',
    '把问题写进交付文件的 `contractQuestions`，交付后停下。',
    '',
    nextHeading('代码里禁止出现的编号'),
    '',
    ...forbiddenLines(module, slice, leakExceptionsOf(module)),
    '',
    '这些编号和标题不能出现在代码、注释、标识符、测试名、日志和错误信息里。',
    '唯一的例外是测试文件字符串字面量里的测试数据（例如断言用的固定值）。',
    '',
    nextHeading('编译和测试命令'),
    '',
    ...(managed
      ? [
        ...(checkSkipped
          ? [
            '- 机器检查阶段被用户跳过：插件不会运行编译和测试命令，也不会给出通过结论。',
            '- 编译和测试阶段本身没有因此被跳过；你可以自己跑来辅助实现，但结果只写进 selfCheck，不算检查证据。',
            '- selfCheck 只写实际跑过的命令和结果；被跳过的阶段不要补跑或编造输出。'
          ]
          : [
            ...(buildSkipped ? ['- 编译阶段被用户跳过：不要运行编译命令，也不要声称编译通过。'] : []),
            ...(testSkipped ? ['- 测试阶段被用户跳过：不要运行测试命令，也不要声称测试通过。'] : []),
            ...(buildSkipped && testSkipped
              ? []
              : stageCommandLines(workspace, {
                build: !buildSkipped, test: !testSkipped, names: authorisedNames
              })),
            '',
            '插件会在检查阶段运行上面这些命令（按授权范围），并以它的结果为准；你只跑需要的，不要跑全量。'
          ]),
        ...manualHintLines(allowedVerification),
        '- Designer 在验证里自己写的新命令不算授权，不会被执行；上面只列工作区配置的命令。',
        '',
        ...verificationCostLines({ scene: 'tasker' }),
        ''
      ]
      : [
        ...commandLines(workspace),
        '',
        '你可以自己跑来迭代，但插件会重新运行一遍，并以插件的结果为准。',
        ''
      ]),
    ...(hasExternal(workspace)
      ? [
        '你的工具表里如果有名字以 mcp__unityMCP__ 开头的工具，可以自己刷新编译、读控制台错误来迭代；',
        '结果写进 selfCheck，只作参考，不算项目侧的编译证据。',
        ''
      ]
      : []),
    nextHeading('交付'),
    '',
    `写到 ${deliveredText}，格式：`,
    '',
    '```json',
    '{',
    '  "filesTouched": ["相对工作区根目录的路径"],',
    '  "report": { "done": "做了什么", "issues": "问题和取舍", "next": "下一步要注意什么" },',
    '  "scopeRequests": [ { "paths": ["……"], "reason": "……" } ],',
    '  "contractQuestions": ["……"],',
    '  "includeExceptions": [ { "file": "路径", "reason": "为什么这条 include 规则可以例外" } ],',
    '  "assetRequests": [ { "paths": ["……"], "reason": "需要用户处理的场景或资产" } ],',
    `  "selfCheck": "跑了哪些命令，结果怎样"${numbered ? ',' : ''}`,
    ...(numbered
      ? ['  "requirementEvidence": [ { "id": "REQ-1", "locations": [ … ], "verification": "……" } ]']
      : []),
    '}',
    '```',
    '',
    '`report` 用中文说人话，像给同事写说明那样，别堆内部术语。',
    '',
    ...(numbered ? requirementEvidenceFormatLines() : []),
    ...taskerReplyLines(`## ${section + 1}. 最后只回复`, delivered, controlled),
    '',
    ...planGenerationLines(module),
  ].join('\n')
}

/**
 * Read the advice format option of a Reviewer book and keep the two axes consistent: the patchless
 * format is issued only on top of the convergence protocol (`reviewFlow: 2`). Older callers pass no
 * version and keep the exact old books.
 * @param options - `{ adviceVersion, reviewFlow }`
 * @returns `{ version, patchless, problem }` from `adviceFormatOf`
 */
function reviewAdviceFormatOf({ adviceVersion, reviewFlow } = {}) {
  const format = adviceFormatOf(adviceVersion)
  if (format.problem !== '') throw new Error(`slice_module：${format.problem}`)
  if (format.patchless && reviewFlow !== 2) {
    throw new Error('slice_module：无建议补丁的审查格式只用于新片协议（reviewFlow 2）；登记记录与任务书不一致，不能出书')
  }
  return format
}

/**
 * The review result shape the Reviewer has to write. The new protocol adds one `repair` object to every
 * finding and every unresolved `previous` entry, because the next fixer is a different person and gets
 * the root-cause package instead of the Reviewer's memory.
 * @param options - `{ reviewFlow, patchless }`; `2` adds the repair fields, anything else keeps the
 *   old shape; `patchless` removes the suggested patch from the repair shape of the issued version
 * @returns Markdown lines
 */
function reviewResultLines({ reviewFlow, patchless = false } = {}) {
  const convergence = reviewFlow === 2
  const findingTail = convergence
    ? [
      '                  "continues": null, "whyNotClosed": "", "checkItem": null,',
      patchless
        ? '                  "repair": { "origin": "initial | same | regression | missed | outside", "risk": "low | normal | core | critical", "cause": "……", "principle": "……", "solution": "……", "cases": [ { "input": …, "expected": …, "test": "预配置测试名" } ], "failure": "execution | coverage | conflict | design | unknown" } } ],'
        : '                  "repair": { "origin": "initial | same | regression | missed | outside", "risk": "low | normal | core | critical", "cause": "……", "principle": "……", "solution": "……", "cases": [ { "input": …, "expected": …, "test": "预配置测试名" } ], "failure": "execution | coverage | conflict | design | unknown", "patch": "……" } } ],'
    ]
    : ['                  "continues": null, "whyNotClosed": "", "checkItem": null } ],']
  return [
    '```json',
    '{',
    '  "checklist": [ { "item": "……", "answer": "safe | issue | unknown", "note": "……" } ],',
    convergence
      ? '  "previous": [ { "id": "……", "status": "resolved | unresolved | refute-accepted | refute-rejected", "evidence": "……", "repair": { … } } ],'
      : '  "previous": [ { "id": "……", "status": "resolved | unresolved | refute-accepted | refute-rejected", "evidence": "……" } ],',
    '  "findings": [ { "severity": "red | yellow | green",',
    '                  "category": "bug | performance | architecture | hard-rule | over-fix | id-leak | contract | other",',
    '                  "file": "lib/x.js", "line": 42, "issue": "现象", "impact": "影响", "fix": "建议",',
    '                  "evidence": "代码片段或命令输出", "triggerPath": "🔴 必填",',
    '                  "failureCondition": { "when": "触发条件", "actual": "实际表现", "expected": "期望表现" },',
    '                  "entry": "tool-action | teammate-receipt | external-result | user-input | existing-data",',
    '                  "reachability": "certain | conditional | contrived | unreachable",',
    ...findingTail,
    '  "unverifiable": ["……"]',
    '}',
    '```'
  ]
}

/**
 * The rules behind the fields that make a finding judgeable: where it shows up, what would be seen when
 * it does, and whether it is the same hole as an earlier one - plus the two clues that only say where to
 * look first, the entrance it came in through and how far the plugin actually gets. They are shared by
 * the built-in and the external book so the two can never ask for different things.
 * @param options - `{ reviewFlow }`; the new protocol states that the Lead no longer re-runs the
 *   technical verification, so the Reviewer's own evidence has to be self-contained
 * @returns Markdown lines
 */
function findingFieldRules({ reviewFlow } = {}) {
  const convergence = reviewFlow === 2
  return [
    '`failureCondition` 是三个字段：`when` 写什么输入、状态或操作顺序会触发，`actual` 写那时实际出现的可观察坏结果，`expected` 写本来期望的结果。三样都要能判真假；「理论上可能」「存在风险」不算失效条件。',
    '`continues` 必须显式表态：这条是前面某一轮同一个洞的延续，就写那条问题的编号（`previous` 或材料包上一轮表里的编号），不是延续就写 `null`，不能省略字段。',
    '`continues` 指名了编号时，`whyNotClosed` 必填：写清上一轮那次修复为什么没堵住这个洞。',
    '`entry` 写这个问题是从哪个真实入口进来的，只能写五个之一：`tool-action`（slice_module 的某个动作，并在 `triggerPath` 里写明是哪个动作）、`teammate-receipt`（子智能体交回的回执或交付文件）、`external-result`（外部 CLI 的结果文件）、`user-input`（用户直接给的内容，比如对话原话、决定原文）、`existing-data`（工作区里已经有的数据，比如旧 module.json、既有配置、既有文件内容）。',
    convergence
      ? '`entry` 缺了或者写了五个以外的值，这一轮不会因此停下：它只是核实清单里的一条线索，让插件和下一轮修复者知道该从哪个入口去复现。'
      : '`entry` 缺了或者写了五个以外的值，这一轮不会因此停下：它只是核实清单里的一条线索，让 Lead 知道该从哪个入口去复现。',
    convergence
      ? '`entry` 写对了也不代表问题就被采信：插件按你写的证据和根因包判断要不要开修复轮，Lead 只按插件提示调度、不做技术复跑，所以证据要能自足，写不出可复现结果的只能算疑问。'
      : '`entry` 写对了也不代表问题就被采信：每一轮 🔴 和必须修项都要 Lead 亲自跑一遍，跑得出来的才进修复轮。',
    '`reachability` 写这个问题有多容易碰到，四档之一：`certain`（按文档正常调用就会触发）、`conditional`（特定合法的数据 / 状态组合下触发，说得出是哪一组）、`contrived`（需要先违反已写明的前提、或极端组合才触发）、`unreachable`（插件自己走不到这个分支）。',
    convergence
      ? '`reachability` 只是给插件分类用的线索，不由你自称严重程度：插件按事实和规则判，写了 `contrived` 不自动降级，写了 `unreachable` 也不自动关掉。缺了或写了四档以外的值不会因此停下，只会在核实清单里标出来。'
      : '`reachability` 只是线索，不做任何自动判定：写了 `contrived` 不降级，写了 `unreachable` 也不自动关掉，判不判由 Lead 实测后决定。缺了或写了四档以外的值，这一轮也不会因此停下，核实清单里会标成「审查者没写可达性」。',
    '缺 `triggerPath`、`failureCondition` 三要素不齐、或者没写 `continues` 的 🔴 与必须修问题会被当成疑问，不开修复轮，只留在结果里。'
  ]
}

/**
 * The built-in delivery-protocol shape guide: ordinary descriptions and concrete danger paths are
 * written differently, and the server grades by verifiable facts rather than by a template or colour.
 *
 * Only the built-in book prints these lines; the external reviewer prompt is frozen and keeps its own
 * wording. The old "missing fields become questions" rule of `findingFieldRules` does not decide this
 * round: a danger path with a missing link is a gap, while an ordinary description with no failure
 * condition stays an ordinary item instead of being pushed into danger fields just to look complete.
 * @returns Markdown lines
 */
function builtInFindingShapeRules() {
  return [
    '走团队交付协议的这一轮，报告按后果写实，分清普通描述和具体危险路径，不要套模板；上面那行「缺字段会被当成疑问」的旧协议口径不用于这一轮的归类：',
    '- 只是可查的普通现象（例如说明不清、可维护性建议、局部写法）：照实写现象、影响和能核对的依据即可，不需要把 `failureCondition`、`triggerPath`、`reachability` 等危险路径字段按模板填满。',
    '- 确实是具体危险路径：必须写清真实入口、可达条件、触发路径、预期与实际的差异、造成的后果和当前可复核原件；缺哪一环就如实写成缺口或待补证，不能回避后果，也不能用「有风险」「理论上可能」代替可判真假的事实。',
    '- 插件只按服务端能核对的事实（真实入口、可达条件、预期与实际差异、后果和当前原件）分级，不看颜色、角色、`repair.risk` 或文字像不像模板；普通描述不因没填危险路径字段而被当成缺证。'
  ]
}

/**
 * The built-in supplement rule for an old hard item that carries no frozen cases: the Reviewer states
 * the complete named acceptance matrix in the `previous` entry, and the plugin checks every item against
 * the real observations of the old and the current check.
 *
 * Only the built-in book prints these lines; the external reviewer prompt is frozen and keeps its own
 * wording.
 * @returns Markdown lines
 */
function builtInOldItemSupplementRules() {
  return [
    '- 上一轮遗留、本身没有冻结用例的旧硬项，你答 `resolved` 时要在 `previous` 这一条的 `repair.cases` 里逐条写出原失效条件的全部输入、测试名和预期结果：`{ "test": "<预配置测试名>", "input": <任意 JSON 值>, "expected": <任意 JSON 值> }`。原条件点名过的输入一个都不能少；声明的集合是否覆盖完整由你负责，插件不替你判断。',
    '- 插件会拿每一条去核旧检查和本轮检查的真实观测：修前确实不符、修后整值相等、同一命令同一输入同一设置；你的 `evidence` 还要引用每一条的真实输入和修前、修后两个真实值。不写 `cases`、少写输入、观测缺失或证据没引用真实值的，旧号保持未决，补齐后再判。',
    '- 原条件里写完整的 JSON 对象或数组时，按一个整体输入声明：`input` 写这个整体值，插件按整值比较，不会把键名或里面的数字当成另外的输入各要一条观测；对象之外另写的标量仍要逐个声明。',
    '- 位置、当前代码、原失效条件三事实、完整断言和观测引用都要由你这一份原件自己给齐；同轮另一份原件不会替你补齐半份证据。整份原件只差这份补证矩阵时，插件不会开修复轮，而是在收件时写明缺什么并要求同轮重派一份新原件；旧原件不能改写，也不能顶替新原件。'
  ]
}

/**
 * The scope rules of a new-protocol round. Both Reviewer books inline them, so the built-in and the
 * external reviewer cannot drift into reviewing different amounts of code or upgrading different kinds
 * of findings.
 * @param options - `{ initial }`; the first real review of a part reviews its design and implementation
 *   in full, while every later round is bound to the original goal and the direct regression
 * @returns Markdown lines
 */
function convergenceReviewerRules({ initial = false } = {}) {
  return [
    initial
      ? '- 这一轮是这个段的初审：全面审查本段的设计与实现（原目标、验收、逐条要求、设计稿和实际改动），不要缩到某一次修复或只看最后一轮改动。'
      : '- 复审只看原目标和直接回归：原目标相关的行为，以及本次修复触达的路径。',
    initial
      ? '- 新发现的问题按任务书末尾的修复价值判断后照实报：值得现在修的真问题不要因为担心扩大范围而漏掉，按级别和根因包规则处理。'
      : '- 新发现的初审遗漏默认进待办；只有严重回归、硬约束、核心验收或重大风险才例外报成本次阻塞。',
    '- 同一根因的问题在 `continues` 里引用原编号并写 `whyNotClosed`；不要改名重报，也不要因为换了实现方式就当新问题。',
    '- 低风险、明确局部的改动，插件会用冻结用例在显式支持观察值的预配置测试上直接核验；其余转定向复核。你交的冻结用例必须能被真实命令判定，不能只给日志摘要或结论。'
  ]
}

/**
 * What the new protocol asks the Reviewer to hand the next fixer. The fixer is a different person, so
 * the root cause, the frozen expectations and the failure history travel through the result object
 * instead of through the Reviewer's memory. The patchless issued version keeps that whole package but
 * forbids a suggested patch and drops the L3 guidance level.
 * @param options - `{ patchless }`; true for the issued format that never accepts a suggested patch
 * @returns Markdown lines
 */
function convergenceRepairRules({ patchless = false } = {}) {
  const lines = [
    '- 每条 finding（纯疑问除外）和 `previous` 里 `unresolved` 的条目都要带 `repair`：这是给下一轮修复者的根因包，不是结论，也不是你替插件做决定。',
    '- `repair.origin` 只能写 `initial`（初审首次发现）、`same`（同一根因的延续）、`regression`（本次修复直接带回的回归）、`missed`（初审遗漏，默认进待办）、`outside`（范围外）；`repair.risk` 只能写 `low`、`normal`、`core`、`critical`。',
    '- `repair.cause` 写你能定位的根因（哪一处逻辑或契约导致），`repair.principle` 写修复必须遵守的原理或算法，`repair.solution` 写建议方案；三样都写不出就不要把它报成阻塞。',
    '- `repair.cases` 是冻结的验收用例，每条 `{ "input": <任意 JSON 值>, "expected": <任意 JSON 值>, "test": "<工作区预配置测试名>" }`；`input` 和 `expected` 必须能用相等判定，`test` 只能写预配置测试的名字，不能写命令。插件只用预配置命令、并且只对显式支持观察值（`observations:true`）的测试在真实运行上复核，其余转定向复核；插件不执行你写的东西。',
    '- `repair.failure` 在你知道上次为什么没修好时才写：`execution`（改了但没执行到）、`coverage`（只覆盖一部分）、`conflict`（与既有行为冲突）、`design`（原方案本身错）、`unknown`。'
  ]
  if (patchless) {
    lines.push(
      '- `repair` 里不要写 `patch` 字段（空值或 null 也不行）：这一版不交只读建议补丁，也不交完整函数或完整测试；带了 patch 整份审查结果会被拒收。',
      '- 修复指导只给根因、原则、最小方法和冻结用例，不再分级，也不能指定预算、命令或测试范围；实现和修复由低成本执行者完成。'
    )
    return lines
  }
  lines.push(
    '- `repair.patch` 只在同一根因两次没修好、你确实有把握时写一个只读的建议补丁；由 Fixer 实施，你不改工作区，也不能要求插件执行补丁里的命令。',
    '- 指导按根因逐级收紧：第一次给方案（L1），同根再失败给原理和反例（L2），仍不收敛才给建议补丁（L3）；你不能指定预算、命令或测试范围。'
  )
  return lines
}

/**
 * The review object an external Reviewer has to hand over: the same four lists the built-in Reviewer
 * writes. Only names and types are fixed here; `validateReview` judges completeness and consistency.
 *
 * The schema stays on the lenient side on purpose, so an external round hands back the same shape a
 * built-in round does instead of being refused for a field the round does not have to be perfect in:
 * the entrance (`entry`) and the reachability (`reachability`) are clues for the Lead's own run, so any
 * text is taken and an unusable value only becomes a hint; the judgement fields (`triggerPath`,
 * `failureCondition`, `continues`, `whyNotClosed`) are left out of `required` as well, because a blocker
 * that does not state them belongs to the same classifier that downgrades a built-in one to a question
 * instead of costing the whole round. The task book still asks for all of them in full.
 * @param options - `{ reviewFlow }`; the new protocol adds the optional `repair` root-cause package to
 *   every finding and every previous entry, because the next fixer is a different person
 * @returns the JSON Schema of a review result
 */
function externalReviewJsonSchema({ reviewFlow } = {}) {
  const schema = {
    type: 'object',
    additionalProperties: true,
    required: ['checklist', 'previous', 'findings', 'unverifiable'],
    properties: {
      checklist: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          required: ['item', 'answer'],
          properties: {
            item: { type: 'string' },
            answer: { type: 'string', enum: ['safe', 'issue', 'unknown'] },
            note: { type: 'string' }
          }
        }
      },
      previous: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          required: ['id', 'status'],
          properties: {
            id: { type: 'string' },
            status: { type: 'string', enum: ['resolved', 'unresolved', 'refute-accepted', 'refute-rejected'] },
            evidence: { type: 'string' }
          }
        }
      },
      findings: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          // The judgement fields are asked for by the task book, not by the schema: a missing one is a
          // question for the Lead (see `questionReasonOf`), never a refusal of the whole round.
          required: ['severity', 'category', 'file', 'issue', 'impact', 'fix', 'evidence'],
          properties: {
            severity: { type: 'string', enum: ['red', 'yellow', 'green'] },
            category: { type: 'string', enum: ['bug', 'performance', 'architecture', 'hard-rule', 'over-fix', 'id-leak', 'contract', 'other'] },
            file: { type: 'string' },
            line: { type: 'integer' },
            issue: { type: 'string' },
            impact: { type: 'string' },
            fix: { type: 'string' },
            evidence: { type: 'string' },
            triggerPath: { type: 'string' },
            failureCondition: {
              type: 'object',
              additionalProperties: true,
              description: '能判真假的失效条件：触发条件、实际表现、期望表现；缺哪个由疑问分类器处理',
              properties: {
                when: { type: 'string', description: '什么输入、状态或操作顺序会触发' },
                actual: { type: 'string', description: '那时实际出现的可观察坏结果' },
                expected: { type: 'string', description: '本来期望的结果' }
              }
            },
            continues: {
              description: '延续的上一轮问题编号；不是延续填 null；缺了会作为疑问交给分类器',
              anyOf: [{ type: 'string' }, { type: 'null' }]
            },
            entry: {
              type: 'string',
              description: '这个问题从哪个真实入口进来的（tool-action、teammate-receipt、external-result、user-input、'
                + 'existing-data）；只作线索，写了别的值也不会因此被拒，核实清单里会标出来'
            },
            reachability: {
              type: 'string',
              description: '这个问题多容易碰到：certain 正常调用就触发、conditional 特定合法数据或状态组合下触发、'
                + 'contrived 要先违反已写明的前提或极端组合才触发、unreachable 插件自己走不到；只作线索，'
                + '写了别的值也不会因此被拒，判不判由 Lead 实测后决定'
            },
            whyNotClosed: {
              type: 'string',
              description: 'continues 指名了编号时必填：上一轮那次修复为什么没堵住这个洞；不是延续填空字符串'
            },
            checkItem: {
              description: '清单条目：序号或原文；和清单无关的问题填 null',
              anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }]
            }
          }
        }
      },
      unverifiable: { type: 'array', items: { type: 'string' } }
    }
  }
  if (reviewFlow === 2) {
    // Added as an optional property on purpose: a round that cannot fill it still hands back a valid
    // object instead of losing the whole review, and the task book is what asks for it in full.
    const repair = convergenceRepairJsonSchema()
    schema.properties.findings.items.properties.repair = repair
    schema.properties.previous.items.properties.repair = repair
  }
  return schema
}

/**
 * The `repair` object a new-protocol Reviewer hands the next fixer. Only the fields that drive the next
 * round are typed; a free-form patch stays text because it is a read-only suggestion, never a command.
 * @returns a fresh JSON Schema object
 */
function convergenceRepairJsonSchema() {
  const anyValue = {
    anyOf: [
      { type: 'string' }, { type: 'number' }, { type: 'boolean' },
      { type: 'null' }, { type: 'array' }, { type: 'object' }
    ]
  }
  return {
    type: 'object',
    additionalProperties: true,
    required: ['origin', 'risk', 'cause'],
    properties: {
      origin: { type: 'string', enum: ['initial', 'same', 'regression', 'missed', 'outside'] },
      risk: { type: 'string', enum: ['low', 'normal', 'core', 'critical'] },
      cause: { type: 'string' },
      principle: { type: 'string' },
      solution: { type: 'string' },
      cases: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          required: ['input', 'expected'],
          properties: {
            input: anyValue,
            expected: anyValue,
            test: { type: 'string' }
          }
        }
      },
      failure: { type: 'string', enum: ['execution', 'coverage', 'conflict', 'design', 'unknown'] },
      patch: { type: 'string' }
    }
  }
}

/**
 * Output schema of one external role. The dispatch hands exactly this schema to the runner and
 * refuses a call that passes something else, so the shape and the types cannot be relaxed later.
 * @param role - `designer` or `reviewer`
 * @param options - `{ mode, reviewFlow }`: `mode` is the design mode the dispatch was started in and
 *   picks the designer schema; `reviewFlow: 2` picks the review schema that carries the optional
 *   `repair` field. A caller that names neither gets exactly the schema this plugin always produced,
 *   which is what an old in-flight dispatch has to keep matching
 * @returns a fresh JSON Schema object
 */
export function externalSchemaOf(role, { mode, reviewFlow } = {}) {
  if (role === 'reviewer') return externalReviewJsonSchema({ reviewFlow })
  return externalDesignResultSchema(mode)
}

/**
 * The sentence about this round's machine evidence, read from the check that really happened.
 *
 * It never asks `workflow.skips`: that answers for the *next* occurrence, and a consumed `once` record
 * is already history, so a stage skipped by the check would read as "not skipped" in the review book.
 * The facts come from `slice.checks.at(-1)`, its `skipped` / `unbased` markers and the verification
 * records of that very check, so a command that never ran is never counted as run.
 * @param module - the module document (unused by the facts, kept for the shared call shape)
 * @param slice - the Slice record
 * @returns one Markdown bullet, the only machine-evidence sentence either Reviewer book adds
 */
function reviewMachineEvidenceLine(module, slice) {
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const check = checks.length > 0 ? checks[checks.length - 1] : null
  if (!isPlainObject(check)) {
    return '- 材料包里没有这次检查的记录：不能假设编译和测试跑过，也不要要求补跑。'
  }
  if (check.skipped === true) {
    return '- 这次机器检查被用户跳过：没有跑编译和测试，材料包里只有材料，不能把没有结果当成通过。'
  }
  if (check.unbased === true) {
    return '- 这次检查没有基线快照（只收集材料）：没有可用的通过结论，不要假设编译和测试跑过。'
  }
  const n = Number.isInteger(check.n) ? check.n : null
  const records = n === null ? [] : (Array.isArray(slice?.verifications) ? slice.verifications : [])
    .filter((item) => isPlainObject(item) && item.stale !== true && item.check === n)
  if (records.length === 0) {
    return '- 本轮没有收录到这次检查的命令验证证据：不能假设编译和测试跑过，也不要要求补跑。'
  }
  const skipped = records.filter((item) => item.skipped === true)
  const ran = records.filter((item) => item.skipped !== true)
  const stages = (Array.isArray(check.skippedStages) ? check.skippedStages : [])
    .map((stage) => SKIPPED_STAGE_TEXT[stage] ?? String(stage))
    .filter((item) => item !== '')
  if (skipped.length === 0 && stages.length === 0) {
    return `- 本轮收录 ${records.length} 项验证证据（执行、复用与外部来源见记录）；不要为了复核这些结果重跑这些命令。`
  }
  const why = []
  if (stages.length > 0) why.push(`${stages.join('、')}阶段被用户跳过`)
  const pathSkipped = skipped.filter((item) => item.skipSource === 'paths')
  if (pathSkipped.length > 0) why.push(`${pathSkipped.length} 条命令因改动不在其 paths 里没跑`)
  const otherSkipped = skipped.filter((item) => item.skipSource !== 'paths' && item.skipSource !== 'stage')
  if (otherSkipped.length > 0) why.push(`${otherSkipped.length} 条命令没有跑`)
  const reason = why.length > 0 ? why.join('；') : '有命令没有跑'
  if (ran.length === 0) {
    return `- 本轮收录 ${records.length} 项验证证据，全部没有执行：${reason}。不能当成已经跑过。`
  }
  return `- 本轮收录 ${records.length} 项验证证据：${ran.length} 项执行或复用，${reason}；执行、复用与外部来源见记录，不要复核或补跑被跳过项。`
}

/** The one rule that keeps every round on a fresh context, stated the same way in both Reviewer books. */
const REVIEWER_FRESH_ROUND_RULE = '- 你是这一轮新派的审查者，不续聊上一轮 Reviewer：上一轮的结论只经材料包里的上一轮问题表和已关闭问题历史表交给你，不要去找旧对话，也不要指望它。'

/** New protocol, fresh child: the previous conclusions arrive only through the package. */
const CONVERGENCE_FRESH_ROUND_RULE = '- 你是这一轮新派的审查者：上一轮的结论只经材料包里的问题表、根因包和历史交给你，不要去找旧对话，也不要指望它。'

/** New protocol, first real review of the part: there is no earlier conclusion to continue from. */
const CONVERGENCE_INITIAL_ROUND_RULE = '- 你是这个段的第一轮审查者：这一轮要全面审查本段的设计与实现（原目标、验收、逐条要求、设计稿和实际改动），不要假设已经有上一轮结论，也不要把范围缩到某一次修复。'

/** New protocol, continued child: the same Reviewer session judges the next round of the same part. */
const CONVERGENCE_CONTINUE_ROUND_RULE = '- 你接着这个段的同一个审查会话往下审：材料以这一轮的材料包为准，你记得的旧结论不算证据，也不要拿记忆代替本轮核实；需要旧上下文就按材料包给的路径去读。'

/**
 * The one line that says where this round stands relative to an earlier reviewer session. The old
 * protocol always starts a fresh Reviewer; the new one continues the child of the same part while the
 * dispatch identity still matches, so the book must not tell a continuing reviewer it is new.
 * @param options - `{ reviewFlow, transport, initial }`; `initial` is true for the first real review of
 *   the part, which has no earlier conclusion to continue from
 * @returns the rule line as a one-item list
 */
function reviewRoundRuleLines({ reviewFlow, transport, initial = false } = {}) {
  if (reviewFlow !== 2) return [REVIEWER_FRESH_ROUND_RULE]
  if (transport === 'continue') return [CONVERGENCE_CONTINUE_ROUND_RULE]
  return [initial === true ? CONVERGENCE_INITIAL_ROUND_RULE : CONVERGENCE_FRESH_ROUND_RULE]
}

/**
 * The tier paragraph both Reviewer books show. It is generated from the same table the review package
 * uses, so the built-in and the external channel describe the same round in the same words.
 * @param tierInfo - `{ tier, baseTier, reason }` of this round
 * @returns Markdown lines
 */
function reviewTierBlockLines(tierInfo) {
  return ['### 这一轮的审查档位与探索范围', '', ...reviewTierLines(tierInfo ?? {}), '']
}

/**
 * The reading list both Reviewer books share. The material package is the only required reading, because
 * every rule of the round is inlined in it; all the other documents are named with their absolute path
 * and opened only when a concrete question needs their full text. Keeping the list in one place is what
 * stops the built-in and the external book from drifting apart.
 * @param options - `{ packagePath, inlineRules, commonPath, standardPath, standardExists, focusPath,
 *   pluginRoot, profiles }`; `inlineRules` is the `resolveDomainRules` result of the round, used to name
 *   the focus files the changed files really hit instead of the Slice default focus
 * @returns Markdown lines
 */
function reviewerReadingLines({
  packagePath, inlineRules, commonPath, standardPath, standardExists, focusPath, pluginRoot, profiles
} = {}) {
  const lines = [
    '必读只有审查材料包：共用审查规则、薄通用核心规则、命中侧重的要点和命中语言的核心规则都已经内联在材料包里，要回答的问题、改动和调用方也在里面。',
    `- 审查材料包：\`${String(packagePath ?? '')}\``
  ]
  // A project standard the plugin can only summarise stays required reading: inlining one sentence in its
  // place would claim the whole document is covered.
  for (const standard of Array.isArray(profiles?.standards) ? profiles.standards : []) {
    if (standard?.builtin !== false) continue
    const missing = standard?.exists === false ? '（缺失，请报告这个路径）' : ''
    lines.push(`- 项目自定义编码标准：\`${String(standard?.path ?? '')}\`${missing}（插件无法内联它的正文，必须读）`)
  }
  // Whether (and how far) these may be opened is the tier's decision, so this line only names the paths:
  // repeating a fixed reading instruction here would fight the tier paragraph right below it.
  lines.push('', '按需查阅（不是必读；能不能打开、打开到什么程度由下面的档位说明决定，项目自定义语言标准是共同例外、必须读）：')
  lines.push(...standardLines('审查标准（用户设定）', standardPath, standardExists === false))
  lines.push(...codeStandardLines(resolvedPluginRootOf(pluginRoot)))
  lines.push(`- 共用审查规则全文：\`${String(commonPath ?? '')}\``)
  const focuses = (Array.isArray(inlineRules?.domainFocuses) ? inlineRules.domainFocuses : [])
    .filter((focus) => String(focus?.path ?? '') !== '')
  if (focuses.length > 0) {
    for (const focus of focuses) lines.push(`- 侧重要点原文（${String(focus?.title ?? '')}）：\`${String(focus.path)}\``)
  } else if (String(focusPath ?? '') !== '') {
    lines.push(`- 侧重要点原文：\`${String(focusPath)}\``)
  }
  // A project standard is required reading above, so only the shipped ones appear in the on-demand list.
  const builtinStandards = (Array.isArray(profiles?.standards) ? profiles.standards : [])
    .filter((standard) => standard?.builtin !== false)
  lines.push(...languageStandardLines({ standards: builtinStandards }, { onDemand: true }))
  lines.push(...languageBoundaryLines(profiles))
  return lines
}

/**
 * The frozen delivery requirements, provenance and upstream/downstream slice scope of a V2 review round.
 *
 * A review round on the delivery protocol has to cover the frozen checks, rules and evidence and know
 * which candidate and check it judges, so the package and the task book show the exact requirements and
 * ask for a verifiable basis or an explicit gap for each one. An old-protocol round has no delivery
 * record and gets no section at all.
 * @param delivery - `{ policyId, risk, requirements, budget, authorization, candidate, check, upstream,
 *   downstream }`, or null
 * @param options - `{ heading }`; the Markdown heading prefix of the section
 * @returns Markdown lines, empty when there is no delivery context
 */
export function deliveryRequirementLines(delivery, { heading = '### 1.1' } = {}) {
  if (!isPlainObject(delivery)) return []
  const requirements = isPlainObject(delivery.requirements) ? delivery.requirements : {}
  const checks = Array.isArray(requirements.checks) ? requirements.checks : []
  const rules = Array.isArray(requirements.rules) ? requirements.rules : []
  const evidence = Array.isArray(requirements.evidence) ? requirements.evidence : []
  const authorization = isPlainObject(delivery.authorization) ? delivery.authorization : null
  const candidate = isPlainObject(delivery.candidate) ? delivery.candidate : null
  const check = isPlainObject(delivery.check) ? delivery.check : null
  const upstream = Array.isArray(delivery.upstream) ? delivery.upstream : []
  const downstream = Array.isArray(delivery.downstream) ? delivery.downstream : []
  const checkVerdict = check === null
    ? ''
    : (check.passed === true ? '通过' : (check.stopped === true ? '被停下' : (check.skipped === true ? '被跳过' : '没有通过')))
  const checkSha12 = check === null ? '' : String(check.patchSha256 ?? '').trim().slice(0, 12)
  const checkOriginal = check !== null && Number.isInteger(check.n) && checkSha12 !== ''
    ? `check:${check.n}@${checkSha12}`
    : ''
  const listOf = (items, render) => items.map((item) => render(item)).join('、')
  return [
    '',
    `${heading} 冻结的交付要求与来源`,
    '',
    '这一轮按下面冻结的交付要求审查；逐条给出可复核的依据，拿不到依据就写明缺口，不能写成通过。已有可复核证据的项不必重复调查。',
    '',
    `- 政策：\`${String(delivery.policyId ?? '')}\`（风险：${String(delivery.risk ?? '')}）`,
    ...(authorization === null
      ? []
      : [`- 授权来源：${String(authorization.source || '未写')}${String(authorization.quote ?? '') === '' ? '' : `，原话「${String(authorization.quote)}」`}`]),
    candidate === null
      ? '- 当前候选：还没有冻结候选'
      : `- 当前候选：\`${String(candidate.candidateId ?? '')}\`（快照 \`${String(candidate.snapshotId ?? '')}\`）`,
    ...(check === null
      ? []
      : [`- 当前检查：第 ${String(check.n ?? '?')} 次（runId \`${String(check.runId ?? '')}\`，提交 \`${String(check.commit ?? '')}\`，patch 指纹 \`${String(check.patchSha256 ?? '')}\`；结论：${checkVerdict}）`]),
    ...(checkOriginal === ''
      ? []
      : [`- 可核原件：本轮检查 patch \`${checkOriginal}\`（规则行号与 finding 依据都以这份已核对指纹的 patch 为准；本轮审查原件是你交回的结果文件，收件时由服务端核对指纹）。`]),
    '- 冻结要求：',
    checks.length === 0
      ? '  - 必需命令：（没有）'
      : `  - 必需命令：${listOf(checks, (item) => `${item?.kind === 'build' ? '编译' : (item?.kind === 'test' ? '测试' : '命令')}「${String(item?.name ?? '')}」`)}`,
    rules.length === 0
      ? '  - 必需规则：（没有）'
      : `  - 必需规则：${listOf(rules, (item) => `\`${String(item?.id ?? '')}@${String(item?.version ?? '')}\``)}`,
    evidence.length === 0
      ? '  - 必需证据：（没有）'
      : `  - 必需证据：${listOf(evidence, (item) => `「${String(item ?? '')}」`)}`,
    ...(isPlainObject(delivery.budget) && Object.keys(delivery.budget).length > 0
      ? [`  - 冻结预算：${Object.entries(delivery.budget).map(([key, value]) => `${key}=${String(value)}`).join('、')}`]
      : []),
    '- 必要上下游范围：',
    upstream.length === 0
      ? '  - 上游切片：（没有）'
      : `  - 上游切片：${listOf(upstream, (item) => `${String(item?.id ?? '')}「${String(item?.title ?? '')}」（${String(item?.status ?? '')}）`)}`,
    downstream.length === 0
      ? '  - 下游受影响的切片：（没有）'
      : `  - 下游受影响的切片：${listOf(downstream, (item) => `${String(item?.id ?? '')}「${String(item?.title ?? '')}」（${String(item?.status ?? '')}）`)}`,
    '- 交证方式：每条要求写清可复核的依据（文件、行号、检查项或已核原件）；拿不到依据就在结果里写成缺口，不要写成通过。',
    '- 规则版本能核对只说明冻结的标准还在，不等于规则已通过；没有可复核依据的规则必须报告为缺口。',
    '- 规则交证：在审查结果顶层写 `"ruleResults": [ { "id": "<规则编号>", "version": "<冻结版本>", "result": "passed | failed | missing", "evidence": [ { "file": "相对路径", "line": 12 } ] } ]`。每条冻结必需规则一条（没有必需规则时可不写）。`evidence` 至少一条，`file` 必须是该规则按冻结批准映射实际命中的本轮真实路径（不是按后缀猜）；纯改名按 patch 记下的真实旧路径与新路径分别核映射。可写三种指向：① `{ "file", "line": N }` 指向 patch 新侧（新增或上下文行）真实行；② 纯删除、或改名文件的旧路径可写旧侧行（可加 `"side": "old"`，旧路径行号按旧原件核）；③ 纯改名或仅元数据改动的文件可只写 `{ "file": 路径 }`（新路径或旧路径均可，可加 `"side": "meta"` 或旧路径 `"side": "old"`），带行号时行号须在该文件已核内容里；改名带内容修改时旧路径写旧侧行、新路径写新侧行。旧路径证据不能冒充新路径，新路径也不能冒充旧路径。可以列多条。只写规则编号、只写 passed 或一句「已检查」不算依据；同一规则既有通过又有缺口或无效记录时按缺口停；交不出可核引用就写 missing。',
    '- 规则结果绑定：服务端只认 id 与冻结版本完全一致、且至少有一条按批准映射可核的依据（上述新侧/旧侧/元数据引用），并把它绑定到本轮审查原件与检查 patch 原件；`failed` 同样要给出可核依据，交不出来只按缺口停、不会当成失败。',
    '- finding 依据：`file` 必须是本轮检查 patch 改动的文件，并在 `line` 写该文件在 patch 新侧（新增或上下文行）的真实行号；纯删除可写被删的旧侧行号；纯改名或仅元数据改动可只在 `file` 写改后路径（或 `line` 指向该文件已核内容内的行号）。只有非空 `evidence` 文字或行号对不上的 finding 拿不到当前原件（重大风险会按缺口、线索只留待澄清）；`evidence` 只引另一语言的已改代码文件、没引到本 finding 的文件算错引代证，不给当前原件；本 finding 的位置可核、另引其他已改文件作佐证不算。`evidence` 的文字含义由审查判断，不做自动语义证明。',
    '- `unverifiable`：按合法交卷口径，超出本轮探索上限、材料或环境不允许验证的有界事项照常写 ok，并把「查了什么、还缺什么」写进 `unverifiable`；它只进审查记录和报告，不自动阻塞本轮，也不会被当成通过。必需证据缺证、必需检查/规则缺口或重大风险不要只写在这里：前者由冻结要求/检查事实拦住，后者要作为 finding 交出并按证据分级阻挡。',
    ''
  ]
}

/**
 * The decisions in force for this Slice and, when the round re-verifies an approved contract decision,
 * the note that binds the Reviewer to that new decision. Only a delivery-protocol review book carries
 * them: the old generations keep exactly the books they were signed with, and a V2 round always carries
 * the delivery requirements its package carries.
 * @param options - `{ module, slice, delivery, reverify }`; `reverify` is the approved decision id
 * @returns Markdown lines, empty when this is not a delivery-protocol round
 */
function reviewDecisionLines({ module, slice, delivery, reverify }) {
  if (!isPlainObject(delivery)) return []
  const decision = String(reverify ?? '').trim()
  return [
    '',
    '### 和这一段有关的决定',
    '',
    ...confirmedDecisionLines(module, slice, []),
    ...(decision === '' ? [] : [
      '',
      `- 这一轮是用户批准契约决定 ${decision} 后的重验：按上面列出的已批准决定和本段受影响范围重新核实，`
        + '不能沿用旧轮结论；旧记录和仍适用的证据留在历史里供参考。'
    ])
  ]
}

/**
 * The one short worth-fixing judgement both Reviewer books end with, for every protocol, round kind and
 * channel. It is prose only: findings keep their existing fields and the result contract stays as is.
 * @returns Markdown lines
 */
function reviewWorthLines() {
  return [
    '- 最终输出前，逐条判断普通 Bug、一般契约偏差或其他偏离契约的问题是否真的有必要现在修：正常合法路径有多易触发？现有保护能否挡住？后果多严重、能否恢复？与最小修复和回归成本相比，收益如何？',
    '- 不为纯形式偏差、无实际收益或假设凑问题；真实可信的重大低频问题、硬约束和必须修项不因稀有或成本略过。',
    '- 核查清单、上一轮问题等历史项和未知照实回答，未知不假装通过；保留的问题用一句话在现有 `impact`、`fix` 等字段说清判断理由，不新增 JSON 字段，不改格式、收件门禁或审查轮次。'
  ]
}

/**
 * Render the Reviewer task book of one review round.
 * @param input - `{ module, slice, partId, round, reviewTaskId, commonPath, standardPath, standardExists,
 *   focusPath, packagePath, resultPath, scope, reason, pluginRoot, profiles, files, inlineRules, tierInfo }`;
 *   `standardPath` is the review standard the user configured, resolved with `resolveDocPath`,
 *   `standardExists` is false when nobody can open it, `pluginRoot` is the plugin directory the code
 *   standard is read from, `profiles`/`files` are the `codeProfiles` rules in force and the files this
 *   round changed, and `inlineRules` is the rule set the package inlines
 * @param options.reviewFlow - `2` for the new protocol, which adds the root-cause package rules; any
 *   other value keeps the old book
 * @param options.adviceVersion - the registered advice format version; `2` is the issued patchless
 *   format (no suggested patch, no L3 guidance); absent keeps the old book
 * @param options.transport - `new` or `continue`; a continued round keeps the same Reviewer session,
 *   so the book cannot claim it is a freshly dispatched reviewer
 * @param options.reverify - the approved contract decision this round re-verifies under, or ''
 * @returns the prompt text (the fingerprint block is added when the file is written)
 */
export function reviewerPrompt({
  module, slice, partId, round, reviewTaskId, commonPath, standardPath, standardExists, focusPath,
  packagePath, resultPath, scope, reason, pluginRoot, incremental = false, profiles, files, inlineRules,
  tierInfo, reviewFlow, transport, controlled = false, reverify = '', delivery = null, adviceVersion
} = {}) {
  const taskId = reviewTaskId === undefined || reviewTaskId === null ? '（任务板暂时没有给出）' : reviewTaskId
  const patchless = reviewAdviceFormatOf({ adviceVersion, reviewFlow }).patchless
  const initialReview = reviewFlow === 2 && isInitialPartReview({ slice, part: partId, round })
  const scopeText = Array.isArray(scope) && scope.length > 0 ? scope.join('、') : '（设计稿没有写范围）'
  // The reviewed files are the patch files when the caller has them; before that the scope is the only
  // thing that says which languages this round is about. The rule set of the round wins when it is there:
  // it was resolved from exactly those files, suffix-less ones included.
  const languageProfiles = reviewLanguageProfilesOf({
    inlineRules,
    profiles,
    files: Array.isArray(files) && files.length > 0 ? files : scope,
    pluginRoot
  })
  return [
    `# Reviewer 任务书：${String(partId ?? '')} 第 ${String(round ?? 1)} 轮审查`,
    '',
    '## 1. 你的角色和边界',
    '',
    '- 你是这一轮的审查者。只读：不改工作区、不碰 git、不派子智能体、不调用 slice_module 工具。',
    reviewMachineEvidenceLine(module, slice),
    '- 只有读代码时产生具体疑问，才跑一条针对性命令，并在结果里写明疑问、命令和输出。不要用 node / python / bash / cmd / PowerShell 内联脚本做探针；工具或命令被拒后改用 read_file / 搜索继续，不能空结果结束。',
    '- 实现者的自述不算证据：材料包里没有 Tasker 的自述，也不用去找。',
    ...reviewRoundRuleLines({ reviewFlow, transport, initial: initialReview }),
    ...(reviewFlow === 2 ? convergenceReviewerRules({ initial: initialReview }) : []),
    ...(hasRequirements(slice?.design)
      ? ['- 材料包里列了已确认的逐条要求（编号加硬约束）。全量审查按「当前段的行为」和「全片的不可动区」逐条核实，从 patch、实际检查结果和只读源码自己判断；只看本轮改动时只判断本轮改动及其调用方，更早的段只查有没有被弄坏，还没开始的段这一轮不判行为。Tasker 交的位置和验证说明只在报告里另列，不能拿来当证据。']
      : []),
    ...(managedWorkflowOf(module?.workflow) ? verificationCostLines({ scene: 'reviewer' }) : []),
    '- 审查没走完之前不发中途消息：进展、局部发现和初步判断都留到全部核实项走完、结论定型后一次性交付，不主动用 `send_message` 报给 Lead，Lead 追问也不拆开说。',
    ...codegraphHintLines(workspaceOf(module, slice).root),
    '',
    '## 2. 团队任务板',
    '',
    `- 你的任务编号是 \`${taskId}\`。`,
    '- 开工时先用 team_task_get 读出 revision，再用 team_task_update（action: claim，expected_revision 用读到的值）认领。',
    '- 结果文件写完后，用 team_task_update（action: complete）标记完成。',
    PARENT_RECEIPT_NOTICE_RULE,
    '',
    '## 3. 必读与按需查阅',
    '',
    ...reviewerReadingLines({
      packagePath, inlineRules, commonPath, standardPath, standardExists, focusPath, pluginRoot,
      profiles: languageProfiles
    }),
    '',
    ...reviewTierBlockLines(tierInfo),
    incremental === true
      ? '这一轮只审增量：材料包里有上一轮的问题和 Tasker 的答复、这一轮的增量（带整函数上下文）、增量函数的调用方、接口变化判断和编译测试结果。产品优先的人审 patch 已按风险保留测试改动、普通测试只给摘要；完整机器 patch 归档按需查看，不要重读全量。'
      : '材料包里有这一段要做什么、侧重、要逐个回答的问题、编译测试结果、改动文件、改动函数的调用方、产品优先的人审 patch（风险相关的测试改动完整保留，普通测试只给摘要；需要看完整改动时按材料包里的路径打开归档的机器 patch）和本轮内联的审查规则。',
    '',
    '## 4. 这次审查的范围和原因',
    '',
    `- 范围：${scopeText}`,
    `- 为什么是这一轮：${String(reason ?? '')}`,
    ...reviewDecisionLines({ module, slice, delivery, reverify }),
    '',
    ...deliveryRequirementLines(delivery, { heading: '### 4.1' }),
    '## 5. 代码里禁止出现的编号',
    '',
    ...forbiddenLines(module, slice, leakExceptionsOf(module)),
    '',
    '这些编号和标题不能出现在代码、注释、标识符、测试名、日志和错误信息里。',
    '唯一的例外是测试文件字符串字面量里的测试数据。审查里发现的按 `category: "id-leak"` 报。',
    '',
    '## 6. 结果写到哪里',
    '',
    `写到 ${controlled ? CONTROLLED_PATH_TEXT : `\`${String(resultPath ?? '')}\``}，格式：`,
    '',
    ...reviewResultLines({ reviewFlow, patchless }),
    '',
    '`checklist` 的条数必须等于材料包第 3 小节「要逐个回答的问题」的条数，每条回答 safe、issue 或 unknown。',
    '只要某条 checklist 答了 issue，就至少有一条 finding 的 checkItem 指向这条的序号（从 1 开始）或完整原文；交付前逐条自检，不能只改 note 不建 finding。',
    '🔴 必须写清触发路径：什么输入或操作、走到哪段代码、出什么错。写不出就写成疑问。',
    ...findingFieldRules({ reviewFlow }),
    ...(reviewFlow === 2 && delivery !== null ? builtInFindingShapeRules() : []),
    ...(reviewFlow === 2 && delivery !== null ? builtInOldItemSupplementRules() : []),
    ...(reviewFlow === 2 ? convergenceRepairRules({ patchless }) : []),
    ...reviewWorthLines(),
    '',
    ...reviewerReplyLines(String(resultPath ?? ''), controlled),
    '',
    ...planGenerationLines(module),
  ].join('\n')
}

/**
 * Render the review task book of an external CLI. The material to read and the rule against
 * unverifiable claims stay; the file path, the team task and the "write it here" instruction go,
 * because an external agent only answers with the review object itself.
 * @param input - `{ module, slice, partId, round, commonPath, standardPath, standardExists, focusPath,
 *   packagePath, scope, reason, pluginRoot, profiles, files, inlineRules, tierInfo }`; `standardPath` is the review
 *   standard the user configured, resolved with `resolveDocPath`, `standardExists` is false when nobody
 *   can open it, `pluginRoot` is the plugin directory the code standard is read from, `profiles`/`files`
 *   are the `codeProfiles` rules in force and the files this round changed, and `inlineRules` is the rule
 *   set the package inlines
 * @param options.reviewFlow - `2` for the new protocol; the external channel always starts a fresh
 *   dispatch, so it gets the fresh-round wording plus the same root-cause package rules as the
 *   built-in book
 * @returns the prompt text (the fingerprint block is added when the file is written)
 */
export function externalReviewerPrompt({
  module, slice, partId, round, commonPath, standardPath, standardExists, focusPath, packagePath, scope,
  reason, pluginRoot, incremental = false, profiles, files, inlineRules, tierInfo, reviewFlow
} = {}) {
  const scopeText = Array.isArray(scope) && scope.length > 0 ? scope.join('、') : '（设计稿没有写范围）'
  const initialReview = reviewFlow === 2 && isInitialPartReview({ slice, part: partId, round })
  const languageProfiles = reviewLanguageProfilesOf({
    inlineRules,
    profiles,
    files: Array.isArray(files) && files.length > 0 ? files : scope,
    pluginRoot
  })
  return [
    `# Reviewer 任务书：${String(partId ?? '')} 第 ${String(round ?? 1)} 轮审查（外部只读）`,
    '',
    '## 1. 你的角色和边界',
    '',
    '- 你是这一轮的审查者。只读：不改工作区、不碰 git、不派子智能体、不调用 slice_module 工具。',
    '- 不要认领团队任务，也不要写任何文件：你的全部交付是最后一条回复里的那个 JSON 对象。',
    '- 这一次走外部只读通道：宿主负责把回答写盘并签发收件凭据，不走内置角色的路径回执，照最后一节回复就行。',
    reviewMachineEvidenceLine(module, slice),
    '- 只有读代码时产生具体疑问，才跑一条针对性命令，并在结果里写明疑问、命令和输出。不要用 node / python / bash / cmd / PowerShell 内联脚本做探针；工具或命令被拒后改用 read_file / 搜索继续，不能空结果结束。',
    '- 实现者的自述不算证据：材料包里没有 Tasker 的自述，也不用去找。',
    ...reviewRoundRuleLines({ reviewFlow, initial: initialReview }),
    ...(reviewFlow === 2 ? convergenceReviewerRules({ initial: initialReview }) : []),
    ...(hasRequirements(slice?.design)
      ? ['- 材料包里列了已确认的逐条要求（编号加硬约束）。全量审查按「当前段的行为」和「全片的不可动区」逐条核实，从 patch、实际检查结果和只读源码自己判断；只看本轮改动时只判断本轮改动及其调用方，更早的段只查有没有被弄坏，还没开始的段这一轮不判行为。Tasker 交的位置和验证说明只在报告里另列，不能拿来当证据。']
      : []),
    ...(managedWorkflowOf(module?.workflow) ? verificationCostLines({ scene: 'reviewer' }) : []),
    '- 审查没走完之前不发中途消息：进展、局部发现和初步判断都留到全部核实项走完、结论定型后一次性交付，中途不交半成品，Lead 追问也不拆开说。',
    '',
    '## 2. 必读与按需查阅',
    '',
    ...reviewerReadingLines({
      packagePath, inlineRules, commonPath, standardPath, standardExists, focusPath, pluginRoot,
      profiles: languageProfiles
    }),
    '',
    ...reviewTierBlockLines(tierInfo),
    incremental === true
      ? '这一轮只审增量：材料包里有上一轮的问题和 Tasker 的答复、这一轮的增量（带整函数上下文）、增量函数的调用方、接口变化判断和编译测试结果。产品优先的人审 patch 已按风险保留测试改动、普通测试只给摘要；完整机器 patch 归档按需查看，不要重读全量。'
      : '材料包里有这一段要做什么、侧重、要逐个回答的问题、编译测试结果、改动文件、改动函数的调用方、产品优先的人审 patch（风险相关的测试改动完整保留，普通测试只给摘要；需要看完整改动时按材料包里的路径打开归档的机器 patch）和本轮内联的审查规则。',
    '',
    '## 3. 这次审查的范围和原因',
    '',
    `- 范围：${scopeText}`,
    `- 为什么是这一轮：${String(reason ?? '')}`,
    '',
    '## 4. 代码里禁止出现的编号',
    '',
    ...forbiddenLines(module, slice, leakExceptionsOf(module)),
    '',
    '这些编号和标题不能出现在代码、注释、标识符、测试名、日志和错误信息里。',
    '唯一的例外是测试文件字符串字面量里的测试数据。审查里发现的按 `category: "id-leak"` 报。',
    '',
    '## 5. 最后只回复一个 JSON 对象',
    '',
    '整个回答就是这个对象，不要包别的字段，也不要写文件：',
    '',
    ...reviewResultLines({ reviewFlow }),
    '',
    '`checklist` 的条数必须等于材料包第 3 小节「要逐个回答的问题」的条数，每条回答 safe、issue 或 unknown。',
    '只要某条 checklist 答了 issue，就至少有一条 finding 的 checkItem 指向这条的序号（从 1 开始）或完整原文；交付前逐条自检，不能只改 note 不建 finding。',
    '上一轮的问题要在 `previous` 里逐个编号回应；没有上一轮就交空数组。',
    '🔴 必须写清触发路径：什么输入或操作、走到哪段代码、出什么错。写不出就写成疑问。',
    ...findingFieldRules({ reviewFlow }),
    ...(reviewFlow === 2 ? convergenceRepairRules() : []),
    ...reviewWorthLines(),
    '',
    ...planGenerationLines(module),
  ].join('\n')
}

/** Severity label used in a fix task book. */
const SEVERITY_TEXT = { red: '🔴', yellow: '🟡', green: '🟢' }
/** How the previous Reviewer verdict reads in a fix task book. */
const VERDICT_TEXT = {
  resolved: '已经解决',
  unresolved: '还没解决',
  'refute-accepted': '接受之前的反驳',
  'refute-rejected': '不接受之前的反驳'
}

/**
 * The problems of one fix round, each followed by the verdict the Reviewer gave last time. The list
 * is also written to disk, but the Tasker has to see why the problem is still open without opening
 * the previous round's review result.
 * @param issues - the fix list, as written to the issue file
 * @returns Markdown lines, empty when there is no problem
 */
function fixIssueLines(issues) {
  const list = (Array.isArray(issues) ? issues : []).filter((issue) => issue !== null && typeof issue === 'object')
  if (list.length === 0) return []
  const lines = ['', '这一轮要处理的问题：', '']
  for (const issue of list) {
    const where = typeof issue.file === 'string' && issue.file !== ''
      ? `（${issue.file}${Number.isInteger(issue.line) ? `:${issue.line}` : ''}）`
      : ''
    lines.push(`- ${String(issue.id ?? '')} ${SEVERITY_TEXT[issue.severity] ?? ''}${where}：${String(issue.issue ?? '')}`)
    const verdict = issue.verdict
    if (verdict !== null && typeof verdict === 'object'
      && typeof verdict.evidence === 'string' && verdict.evidence !== '') {
      const status = VERDICT_TEXT[verdict.status] ?? String(verdict.status ?? '')
      lines.push(`  - 上一轮审查者的意见：${status === '' ? '' : `${status}。`}${verdict.evidence}`)
    }
  }
  lines.push('')
  return lines
}

/** How the origin of a repair package reads in a book. */
const REPAIR_ORIGIN_TEXT = {
  initial: '初审首次发现',
  same: '同根延续',
  regression: '直接回归',
  missed: '初审遗漏',
  outside: '范围外'
}

/** How the risk level of a repair package reads in a book. */
const REPAIR_RISK_TEXT = { low: '低', normal: '普通', core: '核心', critical: '重大' }

/** How a recorded failure cause reads in a book. */
const REPAIR_FAILURE_TEXT = {
  execution: '实现执行',
  coverage: '覆盖不足',
  conflict: '改动冲突',
  design: '设计问题',
  unknown: '原因不明'
}

/**
 * Render one JSON value of a frozen acceptance case the same way every time. A structured value is
 * written as compact JSON, so the fixer and the reviewer can compare the very same text.
 * @param value - any JSON value
 * @returns the display text
 */
export function repairCaseValueTextOf(value) {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text
  } catch {
    return String(value)
  }
}

/** The Chinese label of a repair origin, or an empty string for an unknown one. */
export function repairOriginTextOf(repair) {
  return REPAIR_ORIGIN_TEXT[String(repair?.origin ?? '')] ?? ''
}

/** The Chinese label of a repair risk level, or an empty string for an unknown one. */
export function repairRiskTextOf(repair) {
  return REPAIR_RISK_TEXT[String(repair?.risk ?? '')] ?? ''
}

/** The Chinese label of a recorded failure cause, or an empty string for an unknown one. */
export function repairFailureTextOf(repair) {
  return REPAIR_FAILURE_TEXT[String(repair?.failure ?? '')] ?? ''
}

/**
 * One frozen acceptance case as the books show it: the input, the expected value and the preconfigured
 * test name that may judge it.
 * @param item - one `repair.cases` entry
 * @returns one display line
 */
export function repairCaseTextOf(item) {
  const test = typeof item?.test === 'string' && item.test.trim() !== '' ? `（测试：${item.test.trim()}）` : ''
  return `输入 ${repairCaseValueTextOf(item?.input)} → 期望 ${repairCaseValueTextOf(item?.expected)}${test}`
}

/** The failure condition of one issue as one readable sentence, or an empty string when none is written. */
function failureConditionTextOf(condition) {
  if (!isPlainObject(condition)) return ''
  const when = typeof condition.when === 'string' ? condition.when.trim() : ''
  const actual = typeof condition.actual === 'string' ? condition.actual.trim() : ''
  const expected = typeof condition.expected === 'string' ? condition.expected.trim() : ''
  if (when === '' && actual === '' && expected === '') return ''
  return `当${when === '' ? '（没写触发条件）' : when}时，实际${actual === '' ? '（没写实际表现）' : actual}，期望${expected === '' ? '（没写期望）' : expected}`
}

/**
 * The evidence that says the last attempt did not work. The newest Reviewer verdict wins when it was
 * unresolved or rejected; otherwise the plugin's own verification evidence is used.
 * @param issue - one fix-list entry
 * @returns the evidence text, or an empty string
 */
function counterEvidenceOf(issue) {
  const verdicts = Array.isArray(issue?.verdicts) ? issue.verdicts : []
  const last = verdicts.length > 0 ? verdicts[verdicts.length - 1] : null
  const verdictText = typeof last?.evidence === 'string' ? last.evidence.trim() : ''
  if (verdictText !== '' && (last.status === 'unresolved' || last.status === 'refute-rejected')) return verdictText
  const verify = typeof issue?.verifyEvidence === 'string' ? issue.verifyEvidence.trim() : ''
  if (verify !== '') return verify
  return verdictText
}

/** A suggested patch as an indented code block of one list item. */
function suggestedPatchLines(patch) {
  const text = String(patch ?? '').replace(/\n+$/, '')
  return ['    ```', ...text.split('\n').map((line) => `    ${line}`), '    ```']
}

/**
 * The problems of one new-protocol fix round. Every problem carries the root-cause package the
 * Reviewer handed over - why it broke, why the last attempt missed, the frozen cases and the guidance
 * level - so the next fixer does not have to restore the previous conversation. Only the facts of this
 * root cause are printed; the unrelated round history stays in the record. The patchless issued format
 * prints neither a suggested patch nor a guidance level: it carries no patch and grades no advice.
 * @param issues - the fix list, as written to the issue file
 * @param options - `{ patchless, issuePatchless }`; `patchless` is the round-wide issued format,
 *   `issuePatchless` an optional parallel list that lets each issue keep the format of its own actual
 *   source (an upgrade can leave an old-issued A beside a new-issued B in one list)
 * @returns Markdown lines, empty when there is no problem
 */
function convergenceFixIssueLines(issues, { patchless = false, issuePatchless = null } = {}) {
  const flags = Array.isArray(issuePatchless) ? issuePatchless : null
  const list = (Array.isArray(issues) ? issues : [])
    .map((issue, index) => ({ issue, index }))
    .filter((entry) => entry.issue !== null && typeof entry.issue === 'object')
  if (list.length === 0) return []
  const lines = ['', '这一轮要处理的问题（每条都带根因包，先按根因改，再谈实现）：', '']
  for (const { issue, index } of list) {
    const forIssue = flags !== null && typeof flags[index] === 'boolean' ? flags[index] : patchless
    const where = typeof issue.file === 'string' && issue.file !== ''
      ? `（${issue.file}${Number.isInteger(issue.line) ? `:${issue.line}` : ''}）`
      : ''
    lines.push(`- ${String(issue.id ?? '')} ${SEVERITY_TEXT[issue.severity] ?? ''}${where}：${String(issue.issue ?? '')}`)
    const impact = typeof issue.impact === 'string' ? issue.impact.trim() : ''
    if (impact !== '') lines.push(`  - 影响：${impact}`)
    const condition = failureConditionTextOf(issue.failureCondition)
    if (condition !== '') lines.push(`  - 失效条件：${condition}`)
    // The newest package wins: a later previous-round entry can carry a fuller root cause than the
    // finding that first opened the problem, and the fixer must work from the newest one.
    const repair = latestRepairOf(issue, { patchless: forIssue })
    if (repair === null) {
      lines.push('  - 根因包：审查者没有交根因；先按现象和失效条件定位，拿不准就把问题写进交付文件的 issues，不要猜着改。')
    } else {
      const origin = repairOriginTextOf(repair)
      const risk = repairRiskTextOf(repair)
      const head = [origin === '' ? '来源没写' : origin, risk === '' ? '' : `风险 ${risk}`].filter((item) => item !== '')
      const causeText = [
        typeof repair.cause === 'string' ? repair.cause.trim() : '',
        typeof repair.principle === 'string' ? repair.principle.trim() : ''
      ].filter((item) => item !== '').join('；')
      lines.push(`  - 根因（${head.join('，') || '来源没写'}）：${causeText === '' ? '（没有写）' : causeText}`)
      const solution = typeof repair.solution === 'string' ? repair.solution.trim() : ''
      if (solution !== '') lines.push(`  - 建议方案：${solution}`)
      const failure = repairFailureTextOf(repair)
      if (failure !== '') lines.push(`  - 历史失败：上一次按「${failure}」没修好，这次不要再重复同一条路。`)
      const cases = Array.isArray(repair.cases) ? repair.cases : []
      if (cases.length > 0) {
        lines.push('  - 冻结用例（修后必须全部成立；输入、期望和测试名都不能改）：')
        for (const item of cases) lines.push(`    - ${repairCaseTextOf(item)}`)
      }
      const patch = forIssue ? '' : (typeof repair.patch === 'string' ? repair.patch.trim() : '')
      if (patch !== '') {
        lines.push('  - 建议补丁（只读参考，由你实施；先核对上下文，不要直接照抄）：', ...suggestedPatchLines(patch))
      }
      if (!forIssue) {
        const level = repairLevelOf(repair, { patchless: forIssue }) ?? ''
        if (level !== '') {
          lines.push(`  - 本轮指导级别：${level}（L1 方案、L2 原理与反例、L3 建议补丁；按这一级收敛，不越级扩大范围）`)
        }
      }
    }
    const continues = typeof issue.continues === 'string' ? issue.continues.trim() : ''
    if (continues !== '') {
      const why = typeof issue.whyNotClosed === 'string' ? issue.whyNotClosed.trim() : ''
      lines.push(`  - 同根延续：${continues}${why === '' ? '' : `；上次为什么没堵住：${why}`}`)
    }
    const counter = counterEvidenceOf(issue)
    if (counter !== '') lines.push(`  - 上一轮反证：${counter}`)
  }
  lines.push('')
  return lines
}

/**
 * Render the fix task book of one fix round.
 * @param input - `{ module, slice, moduleDir, sliceDir, fixTaskId, round, issuesPath, issues,
 *   implTaskBookPath, resultPath, scope, pluginRoot, profiles, files, reviewFlow }`; `pluginRoot` is
 *   the plugin directory the code and delivery standards are read from and defaults to the
 *   installation this file ships in, `profiles` are the `codeProfiles` rules in force and `files` the
 *   files the language standards are resolved from. `reviewFlow: 2` renders the convergence book that
 *   carries each problem's root-cause package; any other value keeps the legacy book. `adviceVersion`
 *   is the registered issuance version of the round this fix round consumes: `2` renders the patchless
 *   book (no suggested patch, no guidance level), absent keeps the old convergence book.
 *   `issueAdviceVersions` is an optional parallel list for a mixed fix list (an upgrade can leave an
 *   old-issued issue beside a new-issued one): each issue then prints the format of its own actual
 *   source, while a single-version round keeps the round-level `adviceVersion`
 * @returns the prompt text (the fingerprint block is added when the file is written)
 */
export function fixPrompt({
  module,
  slice,
  moduleDir,
  sliceDir,
  fixTaskId,
  round,
  issuesPath,
  issues,
  implTaskBookPath,
  resultPath,
  scope,
  pluginRoot,
  profiles,
  files,
  workflowMode,
  skippedStages,
  reviewFlow,
  controlled = false,
  minimumGuidance = '',
  adviceVersion,
  issueAdviceVersions = null
} = {}) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const workspace = isPlainObject(workspaces[slice?.workspace]) ? workspaces[slice.workspace] : {}
  const snapshotsDir = `${String(moduleDir ?? '').replace(/[\\/]+$/, '')}/.snapshots`
  const taskId = fixTaskId === undefined || fixTaskId === null ? '（任务板暂时没有给出）' : fixTaskId
  const roundText = String(round ?? 1)
  const convergence = reviewFlow === 2
  const advice = adviceFormatOf(adviceVersion)
  if (advice.problem !== '') throw new Error(`slice_module：${advice.problem}`)
  if (advice.patchless && !convergence) {
    throw new Error('slice_module：无建议补丁的修复格式只用于新片协议（reviewFlow 2）；登记记录与任务书不一致，不能出书')
  }
  // A mixed fix list names the registered issuance version of each issue; a single-version round
  // keeps the round-level `adviceVersion`. Every entry is validated before any line is rendered so a
  // damaged marker can never be guessed as the old or the new format.
  const issueVersions = Array.isArray(issueAdviceVersions) ? issueAdviceVersions : null
  if (issueVersions !== null && issueVersions.length !== (Array.isArray(issues) ? issues.length : 0)) {
    throw new Error('slice_module：修复清单与逐项签发版本数量对不上，不能出书')
  }
  const issueFormats = issueVersions === null ? null : issueVersions.map((value) => {
    const format = adviceFormatOf(value)
    if (format.problem !== '') throw new Error(`slice_module：${format.problem}`)
    if (format.patchless && !convergence) {
      throw new Error('slice_module：无建议补丁的修复格式只用于新片协议（reviewFlow 2）；登记记录与任务书不一致，不能出书')
    }
    return format
  })
  const patchless = advice.patchless
  const issuePatchless = issueFormats === null ? null : issueFormats.map((format) => format.patchless)
  // The round-wide wording below must tell the truth for the whole list: all old keeps the old
  // sentence, all patchless the new one, and a mixed list states both instead of applying one item's
  // version to another.
  const guidanceFlags = issuePatchless
    ?? (Array.isArray(issues) && issues.length > 0 ? issues.map(() => patchless) : [patchless])
  const anyPatchless = guidanceFlags.some((flag) => flag === true)
  const anyOld = guidanceFlags.some((flag) => flag !== true)
  const managed = managedWorkflowOf(workflowMode) || managedWorkflowOf(module?.workflow)
  // The fix book asks the workflow rules too: a consumed once skip must not hide this round's test.
  const buildSkipped = stageIsSkipped(module, slice, 'build')
  const testSkipped = stageIsSkipped(module, slice, 'test')
  const checkSkipped = stageIsSkipped(module, slice, 'check')
  // A fix round is where the language of the change gets lost: the implementation book that carried the
  // standards is long gone, so the same resolution is repeated here from the fix scope. The plugin
  // directory falls back to this installation, like the standard paths of the same section do.
  const namedRoot = pluginRootOf(pluginRoot)
  const languageProfiles = languageProfilesOf({
    profiles,
    files: Array.isArray(files) && files.length > 0
      ? files
      : (Array.isArray(scope) && scope.length > 0 ? scope : slice?.scope),
    pluginRoot: namedRoot === '' ? SELF_PLUGIN_ROOT : namedRoot
  })
  // A fix round keeps the same numbering when the design closed the numbered requirements: only a Slice
  // that opened them gains the section that asks for the evidence again.
  const requirements = Array.isArray(slice?.design?.requirements) ? slice.design.requirements : []
  const numbered = requirements.length > 0 && requirementIdsOf(requirements).length > 0
  let section = 6
  const nextHeading = (title) => {
    section += 1
    return `## ${section}. ${title}`
  }
  return [
    `# Tasker 修复任务书：${slice?.id ?? ''}「${slice?.title ?? ''}」第 ${roundText} 轮修复${convergence ? '（收敛协议）' : ''}`,
    '',
    ...executionBriefLines({
      module,
      slice,
      stage: 'fix',
      scope: Array.isArray(scope) ? scope : (Array.isArray(slice?.scope) ? slice.scope : []),
      workspace,
      managed,
      buildSkipped,
      testSkipped,
      checkSkipped,
      fixList: issues,
      resultPath,
      controlled,
      design: isPlainObject(slice?.design) ? slice.design : null,
      numbered
    }),
    ...minimumGuidanceSectionLines(minimumGuidance),
    '## 1. 你的角色和权限',
    '',
    `- 和实现阶段一样，你是唯一能改工作区的角色。完整的要求和禁令见实现任务书：\`${String(implTaskBookPath ?? '')}\`。`,
    ...(convergence
      ? ['- 你是这一轮修复的 Fixer：不是实现者，也不是上一轮 Fixer；不继承别人的会话、结论和交付文件，只按这份任务书和本轮问题清单工作。']
      : []),
    ...fixReadingLines(pluginRoot, languageProfiles),
    `- 工作区根目录：\`${workspace.root ?? ''}\`。`,
    `- 不要碰 \`${snapshotsDir}\`，不要调用 slice_module 工具。`,
    '- 禁止 git commit、git stash、git checkout --、git reset、git clean；不要改动或撤销不是你做的改动。',
    ...codegraphHintLines(workspace.root),
    '',
    '## 2. 团队任务板',
    '',
    `- 你的任务编号是 \`${taskId}\`。`,
    '- 开工时先用 team_task_get 读出 revision，再用 team_task_update（action: claim，expected_revision 用读到的值）认领。',
    '- 交付前用 team_task_update（action: complete）标记完成。',
    PARENT_RECEIPT_NOTICE_RULE,
    '',
    '## 3. 这个 Slice 已确认的决定',
    '',
    ...confirmedDecisionLines(module, slice, [], { scene: 'fix' }),
    '',
    '## 4. 这次只能改这些路径',
    '',
    ...(Array.isArray(scope) && scope.length > 0
      ? scope.map((item) => `- \`${item}\``)
      : ['- （设计稿没有给出范围，先问 Lead）']),
    '',
    '范围之外的路径先不要改：写进交付文件的 `scopeRequests`，交付后停下。',
    '',
    '## 5. 代码里禁止出现的编号',
    '',
    ...forbiddenLines(module, slice, leakExceptionsOf(module)),
    '',
    '这些编号和标题不能出现在代码、注释、标识符、测试名、日志和错误信息里。',
    '问题编号（段编号加 R、轮次和序号）同样不能写进代码、注释和测试名；答复里写编号是正常的。',
    '',
    '## 6. 这一次要逐条确认的问题',
    '',
    `- 问题清单：\`${String(issuesPath ?? '')}\``,
    ...(convergence
      ? convergenceFixIssueLines(issues, { patchless, ...(issuePatchless === null ? {} : { issuePatchless }) })
      : fixIssueLines(issues)),
    ...(convergence
      ? [
        '- 每条先确认是否成立：成立就按根因包修，答复 `fixed` 并写清改的是哪一处根因；不成立就不改，答复 `refuted` 并附代码位置或命令输出。',
        '- 冻结用例的输入、期望和测试名都不能改；不要为了让用例过而改验证依据、工作区配置或测试。',
        '- 只改根因指向的行为：不顺手推广、不顺手重构、不为边界情况加配置项或抽象层（这些算过度修复）；也不能靠改测试或缩小验收过关。',
        anyPatchless && anyOld
          ? '- 修复答复按每条根因包自身实际签发的口径收敛，不自行扩大或缩小范围：旧签发条目保留原指导级别，指导级别是 L3 时补丁只是只读参考，仍由你判断后实施；新签发条目不再分级，也不交建议补丁。'
          : anyPatchless
            ? '- 修复答复按这一轮根因包里的根因、原则和最小方法收敛，不自行扩大或缩小范围；这一版不交建议补丁，也没有指导级别。'
            : '- 修复答复按这一轮的指导级别收敛，不自行扩大或缩小范围；指导级别是 L3 时补丁只是只读参考，仍由你判断后实施。'
      ]
      : [
        '- 每条先确认是否成立：成立就修，答复 `fixed` 并写清怎么改的；不成立就不改，答复 `refuted` 并附代码位置或命令输出。',
        '- 不要为了少改而把成立的问题说成不成立；也不要反过来，为了显得认真去改不成立的问题。'
      ]),
    '- 交付文件的 `replies` 要覆盖清单里的每个编号；`refuted` 时 `evidence` 不能为空，否则检查不通过。',
    '',
    ...(numbered
      ? [
        nextHeading('这次要重交的要求证据'),
        '',
        ...fixRequirementLines({
          requirements,
          // A fix round shows the very examples design confirmation picked; it never reads the repository
          // again to choose one.
          examples: slice?.requirementExamples,
          partIndex: partIndexOf(slice),
          partCount: partCountOf(slice),
          wholeSlice: isWholeSlice(slice)
        })
      ]
      : []),
    nextHeading('最小修复'),
    '',
    '- 只改问题指向的行为，不顺手推广、不顺手重构。',
    '- 不为一个边界情况加配置项、抽象层或不可达的防御：这些都算过度修复，属于必须修。',
    '',
    ...(convergence
      ? [
        nextHeading('收敛边界'),
        '',
        '- 只改清单里根因指向的路径；范围外的先写进交付文件的 `scopeRequests`，交付后停下。',
        '- 不改契约、验收、测试名、预配置命令和冻结用例；不改检查记录、日志或证据来显得修好了。',
        `- 只交付这一轮的交付文件 ${controlled ? CONTROLLED_PATH_TEXT : `\`${String(resultPath ?? '')}\``}：上一轮 Fixer 的任务书、交付文件和身份都不归你，不要沿用或覆盖。`,
        '- 修不动就如实交回，写清卡在哪里；不要用改测试、缩范围或伪造输出过关。',
        ''
      ]
      : []),
    ...(managed
      ? [
        nextHeading('验证成本'),
        '',
        ...verificationCostLines({ scene: 'fix' }),
        ...(checkSkipped
          ? ['- 机器检查阶段被用户跳过：插件不会重跑编译和测试，也不会给出通过结论；selfCheck 如实写你实际跑过的命令和结果。']
          : [
            ...(buildSkipped ? ['- 编译阶段被用户跳过：不要运行编译命令，也不要声称编译通过。'] : []),
            ...(testSkipped ? ['- 测试阶段被用户跳过：不要运行测试命令，也不要声称测试通过。'] : [])
          ]),
        ''
      ]
      : []),
    nextHeading('交付'),
    '',
    `写到 ${controlled ? CONTROLLED_PATH_TEXT : `\`${String(resultPath ?? '')}\``}，在实现交付格式上多一个答复列表：`,
    '',
    '```json',
    '{',
    '  "filesTouched": ["本 Slice 到目前为止改过的全部文件"],',
    '  "report": { "done": "做了什么", "issues": "问题和取舍", "next": "下一步要注意什么" },',
    '  "scopeRequests": [],',
    '  "contractQuestions": [],',
    '  "includeExceptions": [ { "file": "路径", "reason": "为什么这条 include 规则可以例外" } ],',
    '  "assetRequests": [ { "paths": ["……"], "reason": "需要用户处理的场景或资产" } ],',
    '  "selfCheck": "跑了哪些命令，结果怎样",',
    `  "replies": [ { "id": "问题编号", "result": "fixed | refuted", "how": "怎么改的或为什么反驳", "evidence": "代码位置或命令输出" } ]${numbered ? ',' : ''}`,
    ...(numbered
      ? ['  "requirementEvidence": [ { "id": "REQ-1", "locations": [ … ], "verification": "……" } ]']
      : []),
    '}',
    '```',
    '',
    '`filesTouched` 写本 Slice 到目前为止改过的全部文件，不只是这一轮改的。',
    '`includeExceptions` 和 `assetRequests` 也一样：写本 Slice 到目前为止仍然有效的全部，不只是这一轮新提的。前面几轮申报过、现在还有效的例外和资产请求要再写一遍，否则这一轮的检查会因为同一处 include 判失败，报告里也会看不到还有哪些要你处理。',
    '',
    ...(numbered ? requirementEvidenceFormatLines() : []),
    ...taskerReplyLines(`## ${section + 1}. 最后只回复`, String(resultPath ?? ''), controlled),
    '',
    ...planGenerationLines(module),
  ].join('\n')
}

/**
 * Refuse a mode that never dispatches a Designer. Rendering a design book for it would hand the Lead a
 * task book for a step the user skipped, so the mistake stops here instead of producing a plausible
 * looking prompt.
 * @param value - the mode the caller asked for
 */
function refuseSkippedDesignMode(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === 'A1') {
    throw new Error('slice_module：A1 模式不派 Designer；设计被跳过时应直接进实现，不需要设计任务书')
  }
}

/**
 * The extra role lines a B book adds. B is the standard book with the managed cost rules attached;
 * there is no new section, so the numbering and the fields stay exactly the ones the legacy book has.
 * @param brief - the B brief
 * @returns Markdown bullet lines
 */
function standardModeNote(brief, controlled = false) {
  if (brief === null) return []
  return [
    controlled
      ? '- 这次按 B 标准设计执行：交 `design.md`，设计 JSON 写进派发消息里的原件目的地，收件后正常停下来等用户确认。'
      : '- 这次按 B 标准设计执行：交 `design.md` 和 `design.json`，收件后正常停下来等用户确认。',
    ...verificationCostLines({ scene: 'designer' })
  ]
}

/**
 * The workspaces of the module as the module-level books show them.
 * @param module - the module document
 * @returns Markdown bullet lines
 */
function moduleWorkspaceLines(module) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const entries = Object.entries(workspaces)
  if (entries.length === 0) return ['- 模块还没有登记工作区：先让 Lead 补上，再写大纲。']
  return entries.map(([name, workspace]) => `- 工作区 \`${name}\`：${workspace?.vcs === 'p4' ? 'P4' : 'git'}，`
    + `根目录 \`${String(workspace?.root ?? '')}\``)
}

/**
 * The outline rules of a C book. They say what a Slice boundary means, so the proposal is made of
 * independently deliverable pieces instead of one big change split by file.
 * @returns Markdown lines
 */
function outlineRuleLines() {
  return [
    '- 按验收边界拆片，不按文件拆：每片能独立实现、独立检查、审查和验收。',
    '- 编号必须 `S01`、`S02`……连续，按顺序做；后面的片只能依赖前面的片，不能依赖后面的。',
    '- 每片写清：`title`（一句话）、`delivers`（交付什么）、`acceptance`（能判定真假的验收项，非空数组）、`size`（small/medium/large）、`focus`。',
    '- 模块只有一个工作区时可以省略 `workspace`，有多个工作区时每片都要写。',
    '- 已经在大纲外做完的片用 `doneOutside` 写一句说明；不确定是否做完就写进回复的问题里，不要猜。',
    '- 不写设计正文，也不写每个文件怎么改；不要替用户批准大纲，不要开始实现。',
    '- 片数和大小按实际需要：一片能做完的事不要拆成两片，也不要把会一起坏的东西拆开。',
    ''
  ]
}

/**
 * The `outline.json` shape a C book asks for. The built-in Designer writes it, the external Designer
 * returns the same object wrapped in `design`.
 * @returns Markdown lines
 */
function outlineShapeBodyLines() {
  return [
    '```json',
    '{',
    '  "workflow": "C",',
    '  "slices": [',
    '    { "id": "S01", "title": "……", "delivers": "……", "acceptance": ["……"],',
    '      "size": "small", "focus": "plugin-dev", "dependsOn": [] }',
    '  ]',
    '}',
    '```',
    '',
    '- `id` 从 `S01` 开始连续；`size` 只能是 small、medium、large；`focus` 是设计侧重键。',
    `- 每片必需字段：${OUTLINE_SLICE_REQUIRED.map((field) => `\`${field}\``).join('、')}；可选 dependsOn、workspace、doneOutside。`,
    '- `acceptance` 不能为空，每一项都写成能判定真假的结果。'
  ]
}

/**
 * The A2 fields and their rules. A2 is deliberately smaller than B: no prose document, no split and no
 * numbered requirements, so a Slice that fits is not paid for twice.
 * @returns Markdown lines
 */
function compactDesignBodyLines({ deliveryV2 = false } = {}) {
  return [
    '```json',
    '{',
    '  "scope": ["lib/example/", "test/example.test.js"],',
    '  "guidance": "先改……；边界是……；最容易错在……",',
    '  "risks": ["……？"],',
    '  "verification": { "commands": ["node --test test/example.test.js"], "manual": [] },',
    '  "focus": "plugin-dev",',
    '  "risk": "low",',
    '  "reviewTier": "light"',
    '}',
    '```',
    '',
    `- 必填：${COMPACT_DESIGN_REQUIRED.map((field) => `\`${field}\``).join('、')}。`,
    deliveryV2 === true
      ? '- 可选：`focus`、`focusReason`、`risk`、`reviewTier`、`questions`、`deliveryGuidance`（中高档任务的结构化指导补件，见下）。'
      : '- 可选：`focus`、`focusReason`、`risk`、`reviewTier`、`questions`。',
    '- `scope` 是工作区相对路径，不能为空、不能用绝对路径、不能有 `..`。',
    '- `guidance` 写一段能直接照着实现的话：先动哪里、边界到哪里、最容易踩的坑；不要写伪代码或 `file:line` 清单。',
    '- `risks` 不能为空，每条写成审查时要回答的问题。',
    '- 不要写 `split`、`questions`、`requirements`：A2 不承担分片和逐条要求。',
    '',
    ...verificationCostLines({ scene: 'designer' }),
    ...(deliveryV2 === true ? designerDeliveryGuidanceLines() : [])
  ]
}

/**
 * The three results a single-pass Auto dispatch may hand back, in the words of the book.
 * @returns Markdown lines
 */
function autoShapeBodyLines() {
  return [
    'A2（精简，只写 `design.json`；没有 `designMd`）：',
    '',
    '```json',
    '{ "workflow": "A2", "scope": ["……"], "guidance": "……", "risks": ["……？"],',
    '  "verification": { "commands": [], "manual": [] } }',
    '```',
    '',
    'B（标准，写 `design.md` 和 `design.json`）：',
    '',
    '`design.md` 按顺序写八个小节：1 分段；2 侧重和理由；3 改动范围；4 架构与契约设计；5 具体风险；',
    '6 验证方法；7 风险等级和审查档位；8 需要用户决定的问题。',
    '`design.json` 用标准字段：`focus`、`focusReason`、`risk`、`split`、`scope`、`risks`、`verification`，',
    '可选 `questions`、`reviewTier`、`requirements`；`workflow` 写 `"B"`。',
    '',
    'C（只写 `outline.json`）：',
    '',
    '```json',
    '{ "workflow": "C", "slices": [ { "id": "S01", "title": "……", "delivers": "……",',
    '  "acceptance": ["……"], "size": "small", "focus": "plugin-dev" } ] }',
    '```',
    '',
    '- `workflow` 必填，只能是 `A2`、`B`、`C`；其余字段按你选中的那个模式写全。',
    '- 对外部通道：B 必须同时交 `designMd`；A2 可省；C 不需要 `designMd`。'
  ]
}

/**
 * A forbidden-numbers section with the heading the caller picked, for the books that do not use the
 * legacy `## 10.` numbering.
 * @param heading - the heading line
 * @param module - the module document
 * @param slice - the Slice record, or undefined for a module-level book
 * @param exceptions - the allowed id spellings
 * @returns Markdown lines
 */
function forbiddenSectionAt(heading, module, slice, exceptions = []) {
  return [
    heading,
    '',
    ...forbiddenLines(module, slice, exceptions),
    '',
    '这些编号和标题不能出现在代码、注释、标识符、测试名、日志和错误信息里。',
    '唯一的例外是测试文件字符串字面量里的测试数据（例如断言用的固定值）。',
    ''
  ]
}

/**
 * The closing reply of an external mode book: one JSON object, no files.
 * @param brief - the brief of this dispatch
 * @returns Markdown lines
 */
function externalDesignReplyLines(brief) {
  if (brief?.kind === 'compact') {
    return [
      '不要写文件，也不要把内容放进别的字段；整个回答就是这个对象（A2 没有 `designMd`）：',
      '',
      '```json',
      '{',
      '  "design": {',
      '    "scope": ["……"],',
      '    "guidance": "……",',
      '    "risks": ["……？"],',
      '    "verification": { "commands": [], "manual": [] },',
      '    "focus": "plugin-dev", "risk": "low", "reviewTier": "light"',
      '  }',
      '}',
      '```',
      '',
      '- `design` 里放上面的字段；`designMd` 可省略。'
    ]
  }
  if (brief?.kind === 'outline') {
    return [
      '不要写文件，也不要把内容放进别的字段；整个回答就是这个对象：',
      '',
      '```json',
      '{ "design": { "workflow": "C", "slices": [ { "id": "S01", "title": "……", "delivers": "……",',
      '  "acceptance": ["……"], "size": "small", "focus": "plugin-dev" } ] } }',
      '```',
      '',
      '- `design` 就是 `outline.json` 的内容；不要交 `designMd`。'
    ]
  }
  return [
    '不要写文件，也不要把内容放进别的字段；整个回答就是这个对象：',
    '',
    '```json',
    '{',
    '  "design": {',
    '    "workflow": "A2 或 B 或 C",',
    '    "……": "按你选中的模式写全其余字段"',
    '  },',
    '  "designMd": "只有 workflow 是 B 时必须写；A2 可省；C 不要写"',
    '}',
    '```',
    '',
    '- `design.workflow` 必填，只能是 `A2`、`B`、`C`；A2 写精简字段、B 写标准字段、C 只写 `slices`。'
  ]
}

/**
 * Render a Designer book for a managed mode: A2 compact, C outline, or the single-pass Auto decision.
 * The standard B book keeps its own renderer, because it is the legacy book plus one note.
 * @param input - the same input `designerPrompt` takes, plus optional `effort` and `outlinePath`
 * @param brief - the brief of this dispatch
 * @param options - `{ external }`, true for the read-only external channel
 * @returns the prompt text (the fingerprint block is added when the file is written)
 */
function modeDesignerBook(input = {}, brief, { external = false } = {}) {
  const {
    module, slice, pluginRoot, sliceDir, designTaskId, codeExtensions, standardPaths, profiles, files,
    effort, outlinePath, controlled = false, deliveryV2 = false
  } = input
  const designMd = `${String(sliceDir ?? '')}/design.md`
  const designJson = `${String(sliceDir ?? '')}/design.json`
  const outlineFile = String(outlinePath ?? `${String(sliceDir ?? '')}/outline.json`)
  const taskId = designTaskId === undefined || designTaskId === null ? '（任务板暂时没有给出）' : designTaskId
  const root = String(pluginRoot ?? '').replace(/[\\/]+$/, '')
  const languageProfiles = languageProfilesOf({
    profiles,
    files: Array.isArray(files) ? files : (Array.isArray(slice?.scope) ? slice.scope : []),
    pluginRoot
  })
  const sliceLevel = isPlainObject(slice)
  const effortText = typeof effort === 'string' && effort.trim() !== '' ? `（推理档位 ${effort.trim()}）` : ''
  const heading = sliceLevel
    ? `# Designer 任务书：${slice?.id ?? ''}「${slice?.title ?? ''}」的${brief.label}${external ? '（外部只读）' : ''}${effortText}`
    : `# Designer 任务书：${String(module?.title ?? '')} 的${brief.label}${external ? '（外部只读）' : ''}${effortText}`
  const lines = [heading, '']
  lines.push('## 1. 你的角色和边界', '')
  if (external) {
    lines.push(
      sliceLevel ? '- 你是这个 Slice 的 Designer，只读：不改工作区里的任何代码，也不写任何文件。'
        : '- 你是这个模块的 Designer，只读：不改工作区里的任何代码，也不写任何文件。',
      '- 不要派子智能体，不要调用 slice_module 工具，也不要认领团队任务。',
      '- 这一次走外部只读通道：宿主负责把回答写盘并签发收件凭据，照最后一节回复就行。',
      ...DESIGNER_ROLE_RULES,
      ''
    )
  } else {
    lines.push(
      sliceLevel ? '- 你是这个 Slice 的 Designer，只读，不改工作区里的任何代码。'
        : '- 你是这个模块的 Designer，只读，不改工作区里的任何代码。',
      controlled && brief.kind === 'compact'
        ? `- 你只写一个文件：${CONTROLLED_PATH_TEXT}，内容是一份精简设计 JSON；不要写 design.md，也不要写旧默认结果路径。`
        : brief.kind === 'compact' ? `- 你只能写一个文件：\`${designJson}\`；不要写 design.md。`
          : controlled && brief.kind === 'outline'
            ? `- 你只写一个文件：${CONTROLLED_PATH_TEXT}，内容是阶段大纲 JSON；不要写 design.md 或 design.json。`
            : brief.kind === 'outline' ? `- 你只能写一个文件：\`${outlineFile}\`；不要写 design.md 或 design.json。`
              : controlled
                ? `- 按你选定的模式写：A2/B 把设计 JSON 写进${CONTROLLED_PATH_TEXT}（B 另写 \`${designMd}\`），C 把阶段大纲 JSON 写进同一个原件目的地；不要写旧默认结果路径。`
                : `- 按你选定的模式写一个文件：A2/B 写 \`${designJson}\`，C 写 \`${outlineFile}\`；不要同时写两个。`,
      '- 不要改工作区，不要派子智能体，不要调用 slice_module 工具。',
      ...DESIGNER_ROLE_RULES,
      ''
    )
    lines.push(
      '## 2. 团队任务板',
      '',
      `- 你的任务编号是 \`${taskId}\`。`,
      '- 开工时先用 team_task_get 读出 revision，再用 team_task_update（action: claim，expected_revision 用读到的值）认领。',
      '- 交付文件写完后，用 team_task_update（action: complete）标记完成。',
      '- 任务板暂时用不了时不要停，照常写设计，在最后的回复里说明没认领成功。',
      PARENT_RECEIPT_NOTICE_RULE,
      ''
    )
  }
  lines.push(...contractSection(module, slice))
  let sectionNo = 3
  const next = (title) => {
    sectionNo += 1
    return `## ${sectionNo}. ${title}`
  }
  if (sliceLevel) {
    lines.push(...sliceDecisionSection(module, slice))
    lines.push('## 5. 这个 Slice 在大纲里的定义', '', ...sliceDefinitionLines(module, slice),
      ...designerP4Lines(module, slice, codeExtensions), '')
    lines.push('## 6. 前置 Slice 的报告', '', ...dependencyReportLines(module, slice), '')
    lines.push(...designerReadingLines({ pluginRoot, standardPaths, languageProfiles, root }))
    sectionNo = 7
  } else {
    lines.push(next('工作区和现状'), '', ...moduleWorkspaceLines(module), '')
    const reading = designerReadingLines({ pluginRoot, standardPaths, languageProfiles, root })
    lines.push(next('必读规范'), '', ...reading.slice(2))
  }
  if (brief.kind === 'compact') {
    lines.push(next('这次按 A2 精简设计'), '',
      '- 一份精简 JSON 就够：不写设计稿正文，也不要写 design.md。',
      '- 边界、公开接口与性能/安全红线用 `guidance` 一段话讲清；拿不准的点写成 `risks`。',
      '- A2 不写 split、questions、requirements；真要拆片或必须启用契约级硬要求时，不要硬塞进 A2，在回复的 summary 里说明，让 Lead 改用标准设计。',
      '- 收件后直接进实现，不停下来等用户确认设计：交付前把假设写进 summary 和 risks。',
      '')
    lines.push(next('design.json 的字段'), '', ...compactDesignBodyLines({ deliveryV2 }))
  } else if (brief.kind === 'auto') {
    lines.push(next('单次分流：选最小的够用模式'), '',
      '- A2（精简 JSON）：范围清楚、风险低到中、不需要拆片，也不需要实现前向用户解释架构。',
      '- B（标准设计）：要写清架构边界/接口契约、要拆片，或用户要在实现前确认方案。',
      '- C（阶段大纲）：模块还没有可执行的大纲，或改动顺序必须由用户先批准。',
      '- 把决定写进 design 的 `workflow` 字段，只能是 `A2`、`B`、`C`；不要为了保险选大，能满足验收就用 A2。',
      '- 模式一旦选定就是这次派发的交付口径：A2 直接进实现，B 正常停下等确认，C 的大纲要用户批准后才开工。',
      ...(sliceLevel ? [] : ['- 这次没有可设计的 Slice：交 C 大纲，不要交单片的 A2/B。']),
      '')
    lines.push(...autoShapeBodyLines(), '')
    if (deliveryV2 === true) lines.push(...designerDeliveryGuidanceLines())
    lines.push(...verificationCostLines({ scene: 'designer' }))
  } else {
    lines.push(next('大纲要求'), '', ...outlineRuleLines())
    lines.push(next('outline.json 的格式'), '', ...outlineShapeBodyLines())
  }
  lines.push(...forbiddenSectionAt(next('代码里禁止出现的编号'), module, slice, leakExceptionsOf(module)))
  if (external) {
    lines.push(next('最后只回复一个 JSON 对象'), '', ...externalDesignReplyLines(brief))
  } else {
    lines.push(...designerReplyLines({ designMd, designJson, outlinePath: outlineFile, brief, controlled }))
  }
  lines.push('', ...planGenerationLines(module))
  return lines.join('\n')
}

/**
 * Render the Designer task book of one dispatch. The mode argument picks the book: no mode keeps the
 * legacy standard book byte-for-byte, `B` is that book plus the managed cost note, `A2`, `C` and
 * `auto` get the mode-aware books. `A1` never dispatches a Designer and is refused.
 * @param input - `{ module, slice, pluginRoot, sliceDir, designTaskId, codeExtensions, standardPaths,
 *   profiles, files, workflowMode, effort, outlinePath }`; the mode fields are optional
 * @returns the prompt text (the fingerprint block is added when the file is written)
 */
export function designerPrompt(input = {}) {
  refuseSkippedDesignMode(input.workflowMode)
  const brief = designBriefOf(input.workflowMode)
  if (brief === null) return standardDesignerBook(input)
  if (brief.kind === 'standard') {
    return standardDesignerBook(input, { modeNote: standardModeNote(brief, input.controlled === true) })
  }
  return modeDesignerBook(input, brief, { external: false })
}

/**
 * Render the external design task book of one dispatch, with the same mode rules as the built-in book.
 * @param input - the same input `designerPrompt` takes
 * @returns the prompt text (the fingerprint block is added when the file is written)
 */
export function externalDesignerPrompt(input = {}) {
  refuseSkippedDesignMode(input.workflowMode)
  const brief = designBriefOf(input.workflowMode)
  if (brief === null) return externalStandardDesignerBook(input)
  if (brief.kind === 'standard') return externalStandardDesignerBook(input, { modeNote: standardModeNote(brief) })
  return modeDesignerBook(input, brief, { external: true })
}
