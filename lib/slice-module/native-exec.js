/**
 * Boundary of the designated executor Lead of the single-root native team.
 *
 * The technical root is the only person-facing entry and keeps every human/technical decision. A
 * designated executor Lead is a direct, continuable child of that root, bound to one Slice by the
 * trusted host admission. Inside that Slice it may run the routine slice actions (dispatch, receipt,
 * check, concentrated review, report, evidence registration, status), but it can never run a
 * root/user-reserved action, give a user confirmation on the user's behalf, or act on another Slice
 * or module. This module is the single allow-list and the action-side fallback of that boundary: the
 * tool entry refuses the same actions before dispatch, and every action handler asks again so a
 * handler called directly, or an entrance that missed one action, still cannot advance a reserved
 * step.
 *
 * Nothing here writes state or reads the host; every function is a pure judgement over the action
 * context the tool hands in (`nativeExecutor`, `executorName`, and optionally the bound
 * `nativeSliceId` / `nativeModuleDir` the trusted admission echoed).
 */

import { isAbsolutePath } from '../config.js'
import { pathKey, resolveAbsolute } from './fs-utils.js'

/**
 * The routine actions a designated executor Lead may run inside its authorized Slice. Any action not
 * in this list is reserved to the technical root / the person: approvals, decisions, skip, scope
 * growth, rollback, opening or restarting a Slice, design confirmation, acceptance, scheduling,
 * ending/replanning the module, and the retired V2 controlled delivery protocol (`delivery-attempt`).
 * `choices` is the routine ordinary-group disposition of the concentrated review and stays allowed;
 * technical arbitration (`verdicts`) and user words (`userQuote`) do not.
 */
export const NATIVE_EXECUTOR_ALLOWED_ACTIONS = Object.freeze([
  'status',
  'design-ingest',
  'check',
  'review-render',
  'review-ingest',
  'review-verify',
  'report',
  'evidence-add'
])

/**
 * Internal-only capability of the `design-ingest` A2 auto-confirm path. It is a JS symbol, never a
 * request parameter, so a model call can never open a direct `design-confirm`; only the approved A2
 * continuation inside `design-ingest` passes it (and `designConfirm` re-proves the live A2 state).
 */
export const NATIVE_INTERNAL_A2_CONFIRM = Symbol('native-executor.internal-a2-confirm')

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Whether this action context belongs to a designated executor Lead.
 * @param context - action context built by the tool
 * @returns true only when the trusted admission marked the call as a native executor
 */
export function nativeExecutorActive(context) {
  return isPlainObject(context) && context.nativeExecutor === true
}

/**
 * The executor Lead's name as the trusted admission wrote it, or an empty string.
 * @param context - action context
 * @returns the executor name
 */
export function nativeExecutorNameOf(context) {
  return nativeExecutorActive(context) ? textOf(context.executorName) : ''
}

/**
 * The full DSH agent path of one child an executor Lead is continuing.
 *
 * In DSH a nested subagent is addressed by its complete path (`<executor path>/<child name>`), not
 * by the short name it was created with. Initial dispatches keep the short name (the host appends
 * the parent path itself); continuation messages must name the full path. A name that already
 * carries the executor prefix or is already path-qualified is left untouched.
 * @param context - action context
 * @param name - short child name recorded for the dispatch
 * @returns the name to use in `send_message`
 */
export function nativeAgentPathOf(context, name) {
  const raw = textOf(name)
  const executor = nativeExecutorNameOf(context)
  if (raw === '' || executor === '') return raw
  if (raw === executor || raw.startsWith(`${executor}/`)) return raw
  // A recorded name that already carries a path is taken as the full path it is.
  if (raw.includes('/')) return raw
  return `${executor}/${raw}`
}

/** Whether the legacy fixed-slot task board helpers may run for this action context. */
export function nativeExecutorBoardAllowed(context) {
  return !nativeExecutorActive(context)
}

/**
 * Whether the very binding a designated executor Lead's check started under is still active right now.
 *
 * The check can run build/test commands for a while; the person may revoke the binding, or re-authorize
 * a new start-confirmation (a new operation), without the module revision changing. Right before each
 * synchronous publication select the tool calls this and only a strict synchronous `true` keeps the
 * pass. Every other answer - `false`, a thrown error, a missing seam, a Promise/thenable (an async
 * seam), or any truthy non-boolean value - is a lost binding and sends the check to the stopped branch.
 * A context that is not a native executor call is never narrowed here.
 * @param context - action context (`recheckNativeExecutor` is the synchronous host recheck B installs)
 * @returns true only when the call is not a native executor call or the recheck answered `true`
 */
export function nativeExecutorBindingActiveOf(context) {
  if (!nativeExecutorActive(context)) return true
  const recheck = context?.recheckNativeExecutor
  if (typeof recheck !== 'function') return false
  let answer
  try {
    answer = recheck()
  } catch {
    return false
  }
  // Strictly `true`: a Promise/thenable from an async seam, an object, or a truthy non-boolean never
  // proves the original binding is still active.
  return answer === true
}

/** Normalized comparison key of an absolute module directory, or '' when it is not absolute. */
function moduleKeyOf(value) {
  const text = textOf(value)
  if (text === '' || !isAbsolutePath(text)) return ''
  return pathKey(resolveAbsolute(text))
}

/**
 * Why a designated executor Lead may not run this action, or null when it may.
 *
 * A context that is not marked `nativeExecutor === true` is left to the ordinary path and always
 * answers null. Every refusal sentence is user-visible, names the executor and the action, and says
 * the action did not run. The check is pure and must be called at the top of the action handler,
 * before any read that could lead to a write.
 * @param context - action context (`nativeExecutor`, `executorName`, optional `nativeSliceId` /
 *   `nativeModuleDir`)
 * @param action - action name being called
 * @param params - request parameters of the call
 * @returns a Chinese refusal sentence, or null when the action is allowed
 */
export function nativeExecutorActionProblemOf(context, action, params = {}, internal = null) {
  if (!nativeExecutorActive(context)) return null
  const name = nativeExecutorNameOf(context)
  if (name === '') {
    return '执行 Lead 授权信息不完整（context.executorName 为空）：这次动作不能执行，请回技术根重新核对开工授权'
  }
  const act = textOf(action)
  // The trusted internal A2 auto-confirm is the same approved workflow continuing inside design-ingest,
  // not a model-invoked design-confirm. Only the internal symbol may relax the reserves; `designConfirm`
  // re-proves the live A2 non-high-risk state before taking the baseline.
  const internalA2 = internal === NATIVE_INTERNAL_A2_CONFIRM && act === 'design-confirm'
  if (!internalA2 && !NATIVE_EXECUTOR_ALLOWED_ACTIONS.includes(act)) {
    return `执行 Lead ${name} 不能调用 ${act === '' ? '（未知名）' : act}：这个动作不在执行 Lead 的授权范围（属于技术根或用户保留的动作），请回技术根处理；这次动作没有执行`
  }
  const input = isPlainObject(params) ? params : {}
  // The authoritative slice/module scope comes from the trusted admission. When the host echoed it
  // into the context, an action naming another Slice or module is refused here as well (the tool
  // entry and host.admit refuse it first; this is the action-side fallback). A read-only status is
  // never narrowed.
  if (act !== 'status') {
    const boundSlice = textOf(context.nativeSliceId)
    if (boundSlice !== '') {
      const sliceId = textOf(input.sliceId)
      if (sliceId === '') {
        return `执行 Lead ${name} 的授权只覆盖片 ${boundSlice}，这次 ${act} 没有写明片编号：不能跨片执行，请回技术根处理；这次动作没有执行`
      }
      if (sliceId !== boundSlice) {
        return `执行 Lead ${name} 的授权只覆盖片 ${boundSlice}，这次 ${act} 指向片 ${sliceId}：不能跨片执行，请回技术根处理；这次动作没有执行`
      }
    }
    const boundModule = moduleKeyOf(context.nativeModuleDir)
    if (boundModule !== '') {
      const moduleDir = moduleKeyOf(input.moduleDir)
      if (moduleDir !== '' && moduleDir !== boundModule) {
        return `执行 Lead ${name} 的授权只覆盖模块 ${textOf(context.nativeModuleDir)}，这次 ${act} 指向另一个模块：不能跨模块执行，请回技术根处理；这次动作没有执行`
      }
    }
  }
  // A user's own words and confirmations stay with the technical root: no allowed action may carry
  // them on the executor's behalf.
  // The internal A2 call carries the original request stored at init (not a new user confirmation), so
  // that string is not judged as a model-supplied user word here; the outer design-ingest call already
  // passed the executor boundary and no model parameter can forge the symbol.
  if (!internalA2 && textOf(input.userQuote) !== '') {
    return `执行 Lead ${name} 不能代替用户表态：${act} 带 userQuote（用户原话）属于用户确认，请回技术根处理；这次动作没有执行`
  }
  if (act === 'check') {
    const owned = Array.isArray(input.userOwned)
      ? input.userOwned.some((item) => textOf(item) !== '')
      : textOf(input.userOwned) !== ''
    if (owned) {
      return `执行 Lead ${name} 不能代替用户确认改动：check 带 userOwned 属于用户确认（用户自己的改动），请回技术根处理；这次动作没有执行`
    }
  }
  if (act === 'evidence-add' && textOf(input.by) === 'user') {
    return `执行 Lead ${name} 不能登记用户手动证据（by: user 属于用户动作），请回技术根处理；这次动作没有执行`
  }
  if (act === 'review-verify') {
    const verdicts = input.verdicts
    const present = Array.isArray(verdicts)
      ? verdicts.length > 0
      : (verdicts !== undefined && verdicts !== null && textOf(verdicts) !== '')
    if (present) {
      return `执行 Lead ${name} 不能提交旧片的 verdicts 实测裁决（技术裁决留在技术根），请回技术根处理；这次动作没有执行`
    }
  }
  return null
}
