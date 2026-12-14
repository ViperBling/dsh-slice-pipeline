/**
 * Host-side witness behind the `deliveryAttemptStart` seam of the isolated delivery exercise.
 *
 * The host publishes `subagent/start`, `subagent/end` and `agent/inbox/claimed`; this witness keeps a
 * bounded, memory-only record of the latest of them. It is not a source of delivery state: the module
 * record is read when the seam is asked, and only observations the host really published are used.
 *
 * The witness is only useful when a host explicitly hands it to the tool factory. The plugin does not
 * create it at load time, so a regular session keeps no message text for the delivery protocol at all.
 *
 * It also never answers `not-started`: the events it consumes prove that a child started and what task
 * input it accepted, but no published event proves that a dispatch never started. A host that cannot
 * show a start leaves the answer `unknown`, which keeps the reservation in place.
 */

import { readModule } from './store.js'
import { attemptStartStateOf, hostRunOf, startProofOf } from './delivery-binding.js'
import { isTeamDelivery } from './delivery-contract.js'

/** How many recent host observations one witness table keeps. */
const WITNESS_LIMIT = 256

/** How much of one claimed task input the witness keeps; the dispatch message is three short lines. */
const WITNESS_TEXT_LIMIT = 4096

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** The text a claimed inbox message carries; a child's task input is plain text or text parts. */
function messageTextOf(message) {
  if (!isPlainObject(message)) return ''
  const content = message.content
  if (typeof content === 'string') return content.slice(0, WITNESS_TEXT_LIMIT)
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (isPlainObject(part) && part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    if (parts.length >= 8) break
  }
  return parts.join('\n').slice(0, WITNESS_TEXT_LIMIT)
}

/** The host-provided identity of one message; empty when the host gave none. */
function messageIdOf(value) {
  if (!isPlainObject(value)) return ''
  return textOf(value.id) || textOf(value.messageId) || textOf(value.acceptedMessageId)
}

/** The child session id a host agent payload names. */
function childIdOf(agent) {
  return textOf(agent?.id) || textOf(agent?.session?.id) || textOf(agent?.sessionId)
}

/** The plan generation of one module document, as the records count it. */
function generationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/**
 * The start one persisted attempt record proves, or `unknown`.
 *
 * The record keeps the run the controlled dispatch bound to this attempt under `verifiedRun`; every
 * consumer checks it with the same `startProofOf` the action paths use, so a run of another session,
 * Slice or plan - or a run already recorded for another attempt - still proves nothing here. A record
 * without that evidence keeps the answer `unknown`; the witness never turns a missing entry into a
 * negative answer.
 * @param attempt - one attempt record
 * @param attempts - the Slice's attempt list
 * @param scope - `{ sliceId, planGeneration }` the query works under
 * @returns `{ state, run }`
 */
function persistedStartOf(attempt, attempts, scope) {
  const run = hostRunOf(attempt?.verifiedRun)
  if (run === null) return { state: 'unknown', run: null }
  const proof = startProofOf({ attempt, attempts, startState: 'started', run, scope })
  if (!proof.proven) return { state: 'unknown', run: null }
  return { state: 'started', run: proof.run }
}

/**
 * Create the witness behind the `deliveryAttemptStart` seam.
 *
 * A start is only remembered as a host run with its child, parent session, run id and the identity of
 * the message the host accepted for it. A claim is only remembered for a child this witness saw start,
 * which keeps ordinary conversation text out of the table, and only together with the host-provided
 * message identity, which is what lets a binding reject a follow-up message that copies the dispatch
 * text verbatim.
 * @returns `{ onStart, onEnd, onClaimed, onAcceptedInput, answer, clear, stats }`
 */
export function createDeliveryStartSeam() {
  const starts = new Map()
  const claims = new Map()

  function remember(map, key, value) {
    const id = textOf(key)
    if (id === '') return
    if (map.has(id)) map.delete(id)
    map.set(id, value)
    while (map.size > WITNESS_LIMIT) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  /** The latest host observations of one registered session, newest last. */
  function observedOf(session) {
    const pairs = []
    for (const start of starts.values()) {
      if (textOf(start.parentSessionId) !== session) continue
      pairs.push({ pending: start, claim: claims.get(start.childId) ?? null })
    }
    return pairs
  }

  return {
    /** Remember one published child start together with the message the host accepted for it. */
    onStart(info) {
      if (!isPlainObject(info)) return
      const childId = childIdOf(info)
      if (childId === '') return
      // A new activation of the same child session is a new run: its old claim no longer belongs to it.
      claims.delete(childId)
      remember(starts, childId, {
        childId,
        parentSessionId: textOf(info.parentSessionId) || textOf(info.parent),
        runId: textOf(info.runId),
        // The accepted message is a separate host fact: `info.id` is the child session, never the
        // message, so only an explicitly named accepted message counts here.
        messageId: textOf(info.acceptedMessageId) || textOf(info.messageId),
        source: 'host',
        // The host's own time of the start. The action call that later records it is not a start time
        // and must never be written as one.
        observedAt: new Date().toISOString()
      })
    },

    /** A published child ended; its start stays as evidence, because the attempt it proves may still be open. */
    onEnd(info) {
      if (!isPlainObject(info)) return
      const childId = childIdOf(info)
      if (childId === '') return
      const start = starts.get(childId)
      if (start === undefined) return
      start.endedAt = Date.now()
    },

    /** Remember the task input one started child claimed, with the message identity the host published. */
    onClaimed(payload) {
      if (!isPlainObject(payload)) return
      const childId = childIdOf(payload.agent)
      if (childId === '') return
      // No start, no delivery claim: an ordinary conversation message is never kept by this table.
      if (!starts.has(childId)) return
      const text = messageTextOf(payload.message)
      if (text === '') return
      remember(claims, childId, {
        childId,
        parentSessionId: textOf(starts.get(childId)?.parentSessionId),
        messageId: messageIdOf(payload.message) || textOf(payload.messageId),
        source: 'host',
        text,
        turn: Number.isSafeInteger(payload.turn) ? payload.turn : null,
        at: Date.now()
      })
    },

    /**
     * Remember one dispatch start whose initial input the host adapter has already confirmed.
     *
     * The adapter publishes this narrow input instead of guessing fields on the native start event:
     * the host named the child, its parent, the run and the accepted message, and it read the whole
     * registration identity (attempt number, task book path, fingerprint, destination) in the accepted
     * input before calling this. Both facts are stored together, so a later ordinary message can never
     * replace the accepted one, and no message text is kept here at all.
     * @param input - `{ childId, parentSessionId, runId, messageId, source, observedAt, turn,
     *   attemptId, taskBookPath, taskBookSha12, artifactPath }`
     */
    onAcceptedInput(input) {
      if (!isPlainObject(input)) return
      const childId = textOf(input.childId) || childIdOf(input)
      if (childId === '') return
      const messageId = textOf(input.messageId)
      if (messageId === '') return
      const parentSessionId = textOf(input.parentSessionId)
      const runId = textOf(input.runId)
      remember(starts, childId, {
        childId,
        parentSessionId,
        runId,
        messageId,
        source: 'host',
        observedAt: textOf(input.observedAt) || new Date().toISOString()
      })
      remember(claims, childId, {
        childId,
        parentSessionId,
        attemptId: textOf(input.attemptId),
        taskBookPath: textOf(input.taskBookPath),
        taskBookSha12: textOf(input.taskBookSha12).toLowerCase(),
        artifactPath: textOf(input.artifactPath),
        messageId,
        source: 'host',
        turn: Number.isSafeInteger(input.turn) ? input.turn : null,
        at: Date.now()
      })
    },

    /**
     * Answer what the host can prove about one attempt's real start.
     * @param request - `{ moduleDir, sliceId, taskId, attemptId }` from the action seam
     * @returns `{ state, run }` with `state` `'started'` or `'unknown'`; a host that can prove a
     *   dispatch never started may answer `'not-started'`, which this witness never invents
     */
    async answer({ moduleDir, sliceId, taskId, attemptId } = {}) {
      const dir = textOf(moduleDir)
      const wantedSlice = textOf(sliceId)
      const wantedAttempt = textOf(attemptId)
      if (dir === '' || wantedSlice === '' || wantedAttempt === '') return { state: 'unknown', run: null }
      let module = null
      try {
        module = await readModule(dir)
      } catch {
        return { state: 'unknown', run: null }
      }
      const slice = (Array.isArray(module?.slices) ? module.slices : [])
        .find((item) => textOf(item?.id) === wantedSlice)
      if (!isTeamDelivery(slice)) return { state: 'unknown', run: null }
      const attempts = Array.isArray(slice.deliveryV2.attempts) ? slice.deliveryV2.attempts : []
      const attempt = attempts.find((item) => textOf(item?.attemptId) === wantedAttempt)
      if (attempt === undefined) return { state: 'unknown', run: null }
      const wantedTask = textOf(taskId)
      if (wantedTask !== '' && textOf(attempt.taskId) !== wantedTask) return { state: 'unknown', run: null }
      const session = textOf(attempt.session)
      if (session === '') return { state: 'unknown', run: null }
      const scope = { sliceId: textOf(slice.id), planGeneration: generationOf(module) }
      // A start already persisted by the controlled adapter is the evidence, not this memory table: it
      // survives a restart and is judged with the same binding rule as a recorded host run.
      const persisted = persistedStartOf(attempt, attempts, scope)
      if (persisted.state !== 'unknown') return persisted
      for (const evidence of observedOf(session)) {
        const answer = attemptStartStateOf({ attempts, attemptId: wantedAttempt, evidence, scope })
        if (answer.state !== 'unknown') return answer
      }
      // A cleared or restarted witness has no live observation left, but the record may already carry
      // the host run it proved earlier: the persisted run is the evidence, not this table.
      return attemptStartStateOf({ attempts, attemptId: wantedAttempt, evidence: null, scope })
    },

    /** Drop every observation; a disposed pilot must not keep host facts in memory. */
    clear() {
      starts.clear()
      claims.clear()
    },

    /** What the witness currently holds, for tests of its memory bounds. */
    stats() {
      return { starts: starts.size, claims: claims.size }
    }
  }
}
