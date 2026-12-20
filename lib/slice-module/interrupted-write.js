/**
 * Interruption-safe module writes.
 *
 * A host may cancel a tool call at any moment through `exec.signal`. `updateModule` publishes the new
 * document with one synchronous rename, and everything before it is a moment a cancellation can still
 * be honoured: waiting for the directory lock, preparing the candidate files, and the pause before the
 * retry that follows a busy rename. This module wraps one `updateModule` call so that an aborted signal
 * refuses the write at each of those windows and nothing is published, while a call that was never
 * interrupted keeps the store's own behaviour - including a retry that publishes exactly once.
 *
 * No second lock and no second writer is introduced here. The store's own lock, `beforeCommit`,
 * `beforeSelect` and the synchronous `select` are the only places the signal is read, and the existing
 * trusted project-authorization gate is re-asked before every attempt when one is handed in.
 */

/** Error mark of a write that was refused because the host cancelled the call. */
export const INTERRUPTED_WRITE_CODE = 'ERR_MODULE_WRITE_INTERRUPTED'

const PREFIX = 'slice_module：'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The refusal of a write whose call was cancelled.
 * @param when - what the call was doing when the cancellation was read
 * @returns an error carrying `code: INTERRUPTED_WRITE_CODE`
 */
export function interruptedWriteError(when) {
  const error = new Error(`${PREFIX}这次调用在${when}被中断（signal 已中止）；这次没有写任何状态`)
  error.code = INTERRUPTED_WRITE_CODE
  return error
}

/**
 * Throw when the host has already cancelled this call. An aborted signal never becomes un-aborted, so
 * every later window of the same call refuses as well.
 * @param signal - the host's abort signal (`exec.signal`), or null
 * @param when - what the call was doing when the cancellation was read
 * @throws when `signal.aborted` is true
 */
export function assertWriteNotInterrupted(signal, when) {
  if (signal === null || signal === undefined || signal.aborted !== true) return
  throw interruptedWriteError(when)
}

/**
 * Wrap one `updateModule` call so that a cancelled call can never publish.
 *
 * The signal is read at every window the store owns: before the mutation inside the lock (so a call
 * cancelled while it waited for the lock writes nothing), in `beforeCommit`, in `beforeSelect` - which
 * runs again after every prepared candidate and before every retry - and in the synchronous `select`
 * that shares its tick with the rename. A call that is not cancelled passes through unchanged.
 *
 * The optional gate is the existing trusted project-authorization gate of a controlled delivery. Its
 * own `optionsOf` composition is kept, and its judgement is asked again in `beforeSelect`, so a grant
 * taken back between two attempts stops the retry before anything is published.
 * @param options - `{ signal, mutate, options, gate }`; `options` are the `updateModule` options of the
 *   caller (its own `beforeCommit` / `beforeSelect` / `select` are preserved and run after the check),
 *   `gate` is `{ assertOf(source) }` or null
 * @returns `{ mutate, options }` for `updateModule(moduleDir, revision, mutate, options)`
 */
export function interruptedWriteOf({ signal = null, mutate, options = {}, gate = null }) {
  const base = isPlainObject(options) ? options : {}
  const callerBeforeCommit = typeof base.beforeCommit === 'function' ? base.beforeCommit : null
  const callerBeforeSelect = typeof base.beforeSelect === 'function' ? base.beforeSelect : null
  const callerSelect = typeof base.select === 'function' ? base.select : null
  const assertGate = (source) => {
    if (gate === null || typeof gate.assertOf !== 'function') return
    gate.assertOf(source ?? null)
  }
  const beforeCommit = async (draft, selection = {}) => {
    assertWriteNotInterrupted(signal, '准备写入前')
    assertGate(selection?.original ?? null)
    if (callerBeforeCommit !== null) await callerBeforeCommit(draft, selection)
  }
  const beforeSelect = async (selection = {}) => {
    assertWriteNotInterrupted(signal, '发布择稿前')
    assertGate(selection?.original ?? null)
    if (callerBeforeSelect !== null) await callerBeforeSelect(selection)
  }
  const select = (selection = {}) => {
    assertWriteNotInterrupted(signal, '发布前')
    return callerSelect === null ? 0 : callerSelect(selection)
  }
  const wrappedMutate = (draft) => {
    assertWriteNotInterrupted(signal, '写入前')
    return mutate(draft)
  }
  // The gate's own composition wraps the caller's `beforeCommit` and `select`; only `beforeSelect` is
  // added here, and it asks the same gate again before every attempt.
  const composed = gate !== null && typeof gate.optionsOf === 'function'
    ? gate.optionsOf({ beforeCommit, select })
    : { beforeCommit, select }
  return {
    mutate: wrappedMutate,
    options: {
      ...base,
      ...composed,
      beforeSelect
    }
  }
}
