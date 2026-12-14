/**
 * Non-blocking host observer and bounded background writer for Slice process evidence.
 *
 * Actions in `lib/slice-module/` only hand over small snapshots of committed `module.json`
 * transitions, verified child-command boundaries, Lead workflow measurements, and in-memory
 * material sizes via synchronous observer calls. All disk probing, partition hashing, locking,
 * and atomic sidecar writes happen asynchronously off the foreground path behind bounded queues,
 * concurrency caps, and clean disposal.
 */

import { createHash } from 'node:crypto'

import { pathKey } from '../slice-module/fs-utils.js'
import { missingExternalEvidence } from '../slice-module/evidence-actions.js'
import { modeOf, skips } from '../slice-module/workflow.js'
import { isPlainObject } from './budget.js'
import { categoryOf } from './artifacts.js'
import { isTeamDelivery } from '../slice-module/delivery-contract.js'
import { externalRunOf } from '../slice-module/delivery-external.js'
import {
  ACTOR_ROLES, CAPTURE_EVENT_KINDS, EXECUTION_SOURCES, EXECUTION_STATUSES, GATE_PHASES,
  IDLE_GATE_KINDS, LIMITS, PHASE_STAGES, ROUND_RESULTS, ROUND_STAGES, TERMINAL_END_REASONS,
  WAIT_GATE_KINDS, WAIT_STOP_KINDS, safeCanonicalIso, safeCaptureId, safeSliceId
} from './contract.js'
import { appendPartitionEvents, resolvePartitionIdentity } from './capture-store.js'

const TERMINAL_END_SET = new Set(Object.values(TERMINAL_END_REASONS))
const ALREADY_ENDED_STATUSES = new Set([...Object.values(TERMINAL_END_REASONS), 'submitted'])
const WAIT_STOP_SET = new Set(WAIT_STOP_KINDS)
const ROLE_SET = new Set([ACTOR_ROLES.designer, ACTOR_ROLES.tasker, ACTOR_ROLES.reviewer])
const ROLE_STAGE_SET = new Set([
  PHASE_STAGES.design, PHASE_STAGES.implementation, PHASE_STAGES.review, PHASE_STAGES.recheck, PHASE_STAGES.fix
])
const ROUND_STAGE_SET = new Set(Object.values(ROUND_STAGES))
/** How long one unclaimed dispatch registration keeps waiting for its child's task input. */
const ROLE_DISPATCH_TTL_MS = 6 * 60 * 60 * 1000

const ATTEMPT_KEY_PATTERN = /^[A-Za-z0-9._-]{8,64}$/
const DISPATCH_SHA12_PATTERN = /^[0-9a-f]{12}$/
/** One delivery attempt number as the module records it. */
const DELIVERY_ATTEMPT_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
/** One provider id of a proved model route. */
const PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** One model id of a proved model route. */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

/**
 * One token bucket of a committed usage value: a non-negative safe integer, or null.
 * @param value - stored bucket
 * @returns the bucket, or null when it cannot be stated
 */
function tokenOf(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * The three token buckets of one committed usage value, dropping everything else the host stored.
 * @param usage - `assistant/message` usage value
 * @returns `{ inputTokens?, outputTokens?, totalTokens? }`, or an empty object
 */
function tokenUsageOf(usage) {
  if (!isPlainObject(usage)) return {}
  const out = {}
  const input = tokenOf(usage.inputTokens ?? usage.input_tokens)
  const output = tokenOf(usage.outputTokens ?? usage.output_tokens)
  const total = tokenOf(usage.totalTokens ?? usage.total_tokens)
  if (input !== null) out.inputTokens = input
  if (output !== null) out.outputTokens = output
  if (total !== null) out.totalTokens = total
  return out
}

/**
 * The real route of one committed assistant message, when the host stated it.
 * @param message - committed message value
 * @returns `{ provider, model }`, or null when either part is missing or unusable
 */
function routeOfMessage(message) {
  if (!isPlainObject(message) || !isPlainObject(message.source)) return null
  const provider = message.source.provider
  const model = message.source.model
  if (typeof provider !== 'string' || !PROVIDER_PATTERN.test(provider)) return null
  if (typeof model !== 'string' || !MODEL_ID_PATTERN.test(model)) return null
  return { provider, model }
}

function validCaptureOf(slice) {
  if (!isPlainObject(slice?.metricsCapture)) return null
  if (slice.metricsCapture.version !== 1) return null
  const id = safeCaptureId(slice.metricsCapture.id)
  const startedAt = safeCanonicalIso(slice.metricsCapture.startedAt)
  if (id === null || startedAt === null) return null
  return { id, startedAt }
}

function sliceGenerationOf(moduleRecord, slice) {
  if (Number.isSafeInteger(slice?.generation) && slice.generation >= 1) return slice.generation
  if (Number.isSafeInteger(moduleRecord?.planGeneration) && moduleRecord.planGeneration >= 1) {
    return moduleRecord.planGeneration
  }
  return 1
}

function ownerWorkspaceProjection(record) {
  if (!isPlainObject(record?.workspaces)) return {}
  const names = Object.keys(record.workspaces)
  if (names.length === 0) return {}
  const declared = typeof record.primaryWorkspace === 'string' ? record.primaryWorkspace.trim() : ''
  const ownerName = declared !== ''
    ? (Object.hasOwn(record.workspaces, declared) ? declared : '')
    : (names.length === 1 ? names[0] : '')
  if (ownerName === '') return {}
  const root = record.workspaces[ownerName]?.root
  return typeof root === 'string' && root.trim() !== '' ? { [ownerName]: { root: root.trim() } } : {}
}

function minimalIdentityRecord(record) {
  return {
    planGeneration: Number.isSafeInteger(record?.planGeneration) && record.planGeneration >= 1
      ? record.planGeneration
      : 1,
    createdAt: typeof record?.createdAt === 'string' ? record.createdAt : '',
    primaryWorkspace: typeof record?.primaryWorkspace === 'string' ? record.primaryWorkspace : '',
    workspaces: ownerWorkspaceProjection(record)
  }
}

function syncPartitionGroupKey(moduleDir, record) {
  const gen = Number.isSafeInteger(record?.planGeneration) && record.planGeneration >= 1 ? record.planGeneration : 1
  const created = safeCanonicalIso(record?.createdAt) ?? ''
  return JSON.stringify([pathKey(moduleDir), gen, created])
}

function skippedFinishAtOf(slice) {
  const skipped = Array.isArray(slice?.skippedStages) ? slice.skippedStages : []
  for (let i = skipped.length - 1; i >= 0; i -= 1) {
    const entry = skipped[i]
    if (entry?.stage === 'accept' && entry?.toStatus === 'finished') {
      const at = safeCanonicalIso(entry.at)
      if (at !== null) return at
    }
  }
  return null
}

function currentPartIdOf(slice) {
  const parts = Array.isArray(slice?.parts) ? slice.parts : []
  const idx = Number.isInteger(slice?.currentPart) ? slice.currentPart : 0
  if (idx >= 0 && idx < parts.length) {
    const partId = safeSliceId(parts[idx]?.id ?? parts[idx])
    if (partId !== null) return partId
  }
  return safeSliceId(slice?.id) ?? 'S00'
}

function designSignatureOf(slice) {
  const hash = typeof slice?.design?.jsonSha256 === 'string' && slice.design.jsonSha256 !== ''
    ? slice.design.jsonSha256
    : (typeof slice?.design?.mdSha256 === 'string' ? slice.design.mdSha256 : '')
  const cleaned = hash.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12)
  return cleaned !== '' ? cleaned : 'design'
}

function resolvedStopCountOf(mod, sliceId) {
  let count = 0
  for (const stop of Array.isArray(mod?.stops) ? mod.stops : []) {
    if (!isPlainObject(stop)) continue
    if (stop.sliceId !== undefined && stop.sliceId !== sliceId) continue
    if (stop.resolvedAt != null) count += 1
  }
  return count
}

function gateOccurrenceOf(mod, sliceId, stages) {
  const stageSet = new Set(stages)
  let added = 0
  let revoked = 0
  for (const rule of Array.isArray(mod?.skipRules) ? mod.skipRules : []) {
    if (!isPlainObject(rule)) continue
    if (rule.scope !== 'module' && rule.sliceId !== sliceId) continue
    if (!stageSet.has(rule.stage)) continue
    added += 1
    if (rule.revokedAt != null || (rule.active === false && rule.consumedAt == null)) revoked += 1
  }
  const resolvedStops = resolvedStopCountOf(mod, sliceId)
  const wfChanges = Array.isArray(mod?.workflowHistory) ? mod.workflowHistory.length : 0
  return `g${added}.${revoked}.${resolvedStops}.${wfChanges}`
}

function activeStopWaitGateOf(mod, slice) {
  if (slice?.status !== 'blocked') return null
  const stops = Array.isArray(mod?.stops) ? mod.stops : []
  for (let i = stops.length - 1; i >= 0; i -= 1) {
    const stop = stops[i]
    if (!isPlainObject(stop)) continue
    if (stop.sliceId !== undefined && stop.sliceId !== slice.id) continue
    if (stop.resolvedAt != null) continue
    if (!WAIT_STOP_SET.has(stop.kind)) return null
    const stopAt = safeCanonicalIso(stop.at)
    return {
      kind: CAPTURE_EVENT_KINDS.waitGate,
      gateKind: WAIT_GATE_KINDS.stop,
      gateKey: `stop:${slice.id}:${stop.kind}:${i}:${stopAt ?? 'na'}`,
      at: stopAt,
      reason: stop.kind
    }
  }
  const fallbackKind = slice?.blockedReason?.kind
  if (WAIT_STOP_SET.has(fallbackKind)) {
    return {
      kind: CAPTURE_EVENT_KINDS.waitGate,
      gateKind: WAIT_GATE_KINDS.stop,
      gateKey: `stop:${slice.id}:${fallbackKind}:g${resolvedStopCountOf(mod, slice.id)}:blocked`,
      at: null,
      reason: fallbackKind
    }
  }
  return null
}

function hasPendingExternalEvidence(mod, slice) {
  const wsName = slice?.workspace
  const workspace = typeof wsName === 'string' && isPlainObject(mod?.workspaces?.[wsName])
    ? mod.workspaces[wsName]
    : null
  if (workspace === null) return false
  try {
    return missingExternalEvidence(slice, workspace).length > 0
  } catch {
    return false
  }
}

/**
 * Derive all currently active explicit wait gates and known-idle gates strictly from committed
 * module/Slice state, so opens and closes pair deterministically across session restarts.
 * @param mod - committed module state
 * @param slice - committed Slice state
 * @returns active gate descriptors (at most one wait or idle gate per Slice state)
 */
export function activeGatesOf(mod, slice) {
  if (!isPlainObject(mod) || !isPlainObject(slice)) return []
  const sliceId = safeSliceId(slice.id)
  if (sliceId === null) return []
  if (ALREADY_ENDED_STATUSES.has(slice.status)) return []

  const stopWait = activeStopWaitGateOf(mod, slice)
  if (stopWait !== null) return [stopWait]
  if (slice.status === 'blocked') return []

  const hasWatch = isPlainObject(slice.dispatchWatch)
  const hasPendingCheck = isPlainObject(slice.pendingCheck)
  const hasPendingNextPart = isPlainObject(slice.pendingNextPart)

  if (slice.status === 'designed') {
    const mode = modeOf(mod, slice)
    const occ = gateOccurrenceOf(mod, sliceId, ['design-confirm'])
    if (mode === 'A2') {
      // A2 spends its confirmation inside the design-ingest call itself: a low or medium risk design
      // goes straight on to the baseline and the implementation dispatch, so the `designed` state is
      // an internal step of that one call, never a handoff that parks. Only a high risk really waits
      // for a person; the consumed A2 confirmation is not a known-idle interval.
      if (slice.design?.risk !== 'high') return []
      return [{
        kind: CAPTURE_EVENT_KINDS.waitGate,
        gateKind: WAIT_GATE_KINDS.highRiskConfirm,
        gateKey: `hrc:${sliceId}:${designSignatureOf(slice)}:${occ}`,
        at: null
      }]
    }
    if (skips(mod, slice, 'design-confirm')) {
      if (hasWatch || hasPendingCheck || hasPendingNextPart) return []
      return [{
        kind: CAPTURE_EVENT_KINDS.idleGate,
        gateKind: IDLE_GATE_KINDS.readyForConfirmSkip,
        gateKey: `ics:${sliceId}:${designSignatureOf(slice)}:${occ}`,
        at: null
      }]
    }
    return [{
      kind: CAPTURE_EVENT_KINDS.waitGate,
      gateKind: WAIT_GATE_KINDS.designConfirm,
      gateKey: `dc:${sliceId}:${designSignatureOf(slice)}:${occ}`,
      at: null
    }]
  }

  if (slice.status === 'delivered' || slice.status === 'accept-ready') {
    if (skips(mod, slice, 'accept')) return []
    const checksLen = Array.isArray(slice.checks) ? slice.checks.length : 0
    const reviewsLen = Array.isArray(slice.reviews) ? slice.reviews.length : 0
    const occ = gateOccurrenceOf(mod, sliceId, ['accept'])
    return [{
      kind: CAPTURE_EVENT_KINDS.waitGate,
      gateKind: WAIT_GATE_KINDS.delivered,
      gateKey: `del:${sliceId}:${checksLen}:${reviewsLen}:${occ}`,
      at: safeCanonicalIso(slice.deliveredAt)
    }]
  }

  if (hasWatch || hasPendingCheck || hasPendingNextPart) return []

  if (slice.status === 'checked' || slice.status === 'review-ready') {
    if (hasPendingExternalEvidence(mod, slice)) return []
    const partId = currentPartIdOf(slice)
    const checksLen = Array.isArray(slice.checks) ? slice.checks.length : 0
    const reviewsLen = Array.isArray(slice.reviews) ? slice.reviews.length : 0
    const occ = gateOccurrenceOf(mod, sliceId, ['review', 'recheck'])
    return [{
      kind: CAPTURE_EVENT_KINDS.idleGate,
      gateKind: IDLE_GATE_KINDS.readyForReview,
      gateKey: `ir:${sliceId}:${partId}:${checksLen}:${reviewsLen}:${occ}`,
      at: null
    }]
  }

  if (slice.status === 'reviewed' || slice.status === 'report-ready') {
    const partId = currentPartIdOf(slice)
    const checksLen = Array.isArray(slice.checks) ? slice.checks.length : 0
    const reviewsLen = Array.isArray(slice.reviews) ? slice.reviews.length : 0
    const occ = gateOccurrenceOf(mod, sliceId, ['report'])
    return [{
      kind: CAPTURE_EVENT_KINDS.idleGate,
      gateKind: IDLE_GATE_KINDS.readyForReport,
      gateKey: `ip:${sliceId}:${partId}:${checksLen}:${reviewsLen}:${occ}`,
      at: null
    }]
  }

  return []
}

function resolveTerminalEndAt(postModule, postSlice, fallbackAt) {
  const status = postSlice?.status
  if (status === 'accepted') return safeCanonicalIso(postSlice.acceptedAt) ?? fallbackAt
  if (status === 'finished') {
    return skippedFinishAtOf(postSlice) ?? safeCanonicalIso(postSlice.deliveredAt) ?? fallbackAt
  }
  if (status === 'abandoned') {
    return safeCanonicalIso(postSlice.abandonedAt) ?? safeCanonicalIso(postModule?.closedAt) ?? fallbackAt
  }
  if (status === 'reverted') return safeCanonicalIso(postSlice.revertedAt) ?? fallbackAt
  return fallbackAt
}

function diffCommittedModule({ preBinding = null, preModule = null, postModule, at } = {}) {
  const postGen = Number.isSafeInteger(postModule?.planGeneration) && postModule.planGeneration >= 1
    ? postModule.planGeneration
    : 1
  const postCreatedAt = safeCanonicalIso(postModule?.createdAt) ?? ''
  const nextSlices = new Map()
  const emptyState = { planGeneration: postGen, createdAt: postCreatedAt, slices: nextSlices }

  if (!isPlainObject(postModule)) return { events: [], bindingState: emptyState }
  const revision = Number.isSafeInteger(postModule.revision) && postModule.revision >= 1 ? postModule.revision : null
  if (revision === null) return { events: [], bindingState: emptyState }
  const postSlices = Array.isArray(postModule.slices) ? postModule.slices : []
  if (postSlices.length === 0) return { events: [], bindingState: emptyState }

  let sameGeneration = false
  let preSliceById = null
  if (preBinding !== null) {
    sameGeneration = preBinding.planGeneration === postGen && preBinding.createdAt === postCreatedAt
  } else if (isPlainObject(preModule)) {
    sameGeneration = (Number.isSafeInteger(preModule.planGeneration) && preModule.planGeneration >= 1
      ? preModule.planGeneration
      : 1) === postGen
      && (safeCanonicalIso(preModule.createdAt) ?? '') === postCreatedAt
    if (sameGeneration) {
      preSliceById = new Map()
      for (const item of Array.isArray(preModule.slices) ? preModule.slices : []) {
        const id = safeSliceId(item?.id)
        if (id !== null) preSliceById.set(id, item)
      }
    }
  }

  const fallbackAt = safeCanonicalIso(at) ?? safeCanonicalIso(postModule.updatedAt)
  const events = []

  for (const postSlice of postSlices) {
    if (!isPlainObject(postSlice)) continue
    const sliceId = safeSliceId(postSlice.id)
    const capture = validCaptureOf(postSlice)
    if (sliceId === null || capture === null) continue

    let sameCapture = false
    let preEnded = false
    let preGates = []
    if (sameGeneration) {
      if (preBinding !== null) {
        const prev = preBinding.slices.get(sliceId) ?? null
        sameCapture = prev !== null && prev.captureId === capture.id
        if (sameCapture) {
          preEnded = ALREADY_ENDED_STATUSES.has(prev.status)
          preGates = prev.gates
        }
      } else if (preSliceById !== null) {
        const preSlice = preSliceById.get(sliceId) ?? null
        const preCapture = preSlice !== null ? validCaptureOf(preSlice) : null
        sameCapture = preCapture !== null && preCapture.id === capture.id
        if (sameCapture) {
          preEnded = ALREADY_ENDED_STATUSES.has(preSlice?.status)
          preGates = activeGatesOf(preModule, preSlice)
        }
      }
    }

    const sliceGeneration = sliceGenerationOf(postModule, postSlice)
    const base = { sliceId, captureId: capture.id, sliceGeneration, revision }

    if (!sameCapture) {
      events.push({
        key: `lc:start:${capture.id}`,
        kind: CAPTURE_EVENT_KINDS.lifecycle,
        ...base,
        phase: 'start',
        at: capture.startedAt,
        reason: 'start'
      })
    }

    const enteredTerminal = TERMINAL_END_SET.has(postSlice.status) && (!sameCapture || !preEnded)
    const endAt = enteredTerminal
      ? (resolveTerminalEndAt(postModule, postSlice, fallbackAt) ?? capture.startedAt)
      : null
    if (enteredTerminal && endAt !== null) {
      events.push({
        key: `lc:end:${capture.id}`,
        kind: CAPTURE_EVENT_KINDS.lifecycle,
        ...base,
        phase: 'end',
        at: endAt,
        reason: postSlice.status
      })
    }

    const postGates = activeGatesOf(postModule, postSlice)
    // Retain only lightweight per-slice identity, status, and active gate descriptors—no deep cloning.
    nextSlices.set(sliceId, {
      captureId: capture.id,
      status: typeof postSlice.status === 'string' ? postSlice.status : '',
      gates: postGates
    })
    const gateCloseAt = endAt ?? fallbackAt ?? capture.startedAt

    for (const prev of preGates) {
      const stillOpen = postGates.some((next) => (
        next.kind === prev.kind && next.gateKind === prev.gateKind && next.gateKey === prev.gateKey
      ))
      if (!stillOpen && gateCloseAt !== null) {
        events.push({
          key: `${prev.kind}:close:${capture.id}:${prev.gateKey}`,
          kind: prev.kind,
          ...base,
          phase: GATE_PHASES.close,
          gateKind: prev.gateKind,
          gateKey: prev.gateKey,
          at: gateCloseAt
        })
      }
    }

    for (const next of postGates) {
      const wasOpen = preGates.some((prev) => (
        prev.kind === next.kind && prev.gateKind === next.gateKind && prev.gateKey === next.gateKey
      ))
      const openAt = next.at ?? fallbackAt ?? capture.startedAt
      if (!wasOpen && openAt !== null) {
        events.push({
          key: `${next.kind}:open:${capture.id}:${next.gateKey}`,
          kind: next.kind,
          ...base,
          phase: GATE_PHASES.open,
          gateKind: next.gateKind,
          gateKey: next.gateKey,
          at: openAt,
          ...(next.reason ? { reason: next.reason } : {})
        })
      }
    }
  }

  return { events, bindingState: emptyState }
}

/**
 * Extract deterministic lifecycle and wait/idle gate transition events from two committed
 * `module.json` snapshots of the same plan generation.
 * @param options - `{ preModule, postModule, at }`
 * @returns array of normalized sidecar event records
 */
export function extractCommittedEvents({ preModule, postModule, at } = {}) {
  return diffCommittedModule({ preModule, postModule, at }).events
}

function shortRelPathHash(relPath) {
  return createHash('sha256').update(String(relPath)).digest('hex').slice(0, 12)
}

/**
 * Create a bounded, non-blocking metrics collector wired to one DSH home directory.
 * @param options - `{ dshHome, lockWaitMs, onError }`
 * @returns `{ observer, flush, clearModule, dispose, stats }`
 */
export function createMetricsCollector({ dshHome, lockWaitMs = LIMITS.captureLockWaitMs, onError } = {}) {
  let disposed = false
  let scheduled = null
  const queue = []
  let queuedEvents = 0
  let droppedEvents = 0
  let droppedBatches = 0

  const bindings = new Map()
  const invalidatedGroups = new Set()
  const partitionChains = new Map()
  const pendingGapCapturesByGroup = new Map()
  const activeWorkers = new Set()
  let activeWriteCount = 0

  // In-memory only state of the role observation: which dispatch instructions this plugin handed out,
  // which child owns which instruction (matched from the short task-input message it claimed), and the
  // model attempts currently running inside those children. Nothing here is persisted unless a
  // completed attempt becomes a sidecar execution event; task book paths and fingerprints are dropped
  // as soon as the binding is made or lost.
  const roleDispatches = new Map()
  const childParents = new Map()
  const childBindings = new Map()
  // Children whose delivery attempt number was proven by the persisted host run. This is not a text
  // match: the record in the module already tied the attempt to one child session and one run, and
  // only that exact run may produce the model calls counted for the attempt.
  const deliveryBindings = new Map()
  const openAttempts = new Map()
  const completedAttempts = new Map()
  const recentSettlements = new Map()

  function rememberBounded(map, key, value, cap) {
    if (map.has(key)) map.delete(key)
    map.set(key, value)
    while (map.size > cap) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  function dropRoleBindingState(predicate) {
    for (const [key, value] of [...roleDispatches.entries()]) {
      if (predicate(value)) roleDispatches.delete(key)
    }
    for (const [key, value] of [...childBindings.entries()]) {
      if (predicate(value)) childBindings.delete(key)
    }
    for (const [key, value] of [...deliveryBindings.entries()]) {
      if (predicate(value)) deliveryBindings.delete(key)
    }
    for (const [key, value] of [...openAttempts.entries()]) {
      if (predicate(value.binding)) openAttempts.delete(key)
    }
  }

  function captureContextOf(moduleDir, modRecord, sliceId) {
    if (typeof moduleDir !== 'string' || moduleDir.trim() === '' || !isPlainObject(modRecord)) return null
    const slice = (Array.isArray(modRecord.slices) ? modRecord.slices : []).find((item) => item?.id === sliceId)
    const capture = validCaptureOf(slice)
    const validSliceId = safeSliceId(sliceId)
    const revision = Number.isSafeInteger(modRecord.revision) && modRecord.revision >= 1 ? modRecord.revision : null
    if (capture === null || validSliceId === null || revision === null) return null
    return {
      slice,
      capture,
      sliceGeneration: sliceGenerationOf(modRecord, slice),
      revision,
      identityRecord: minimalIdentityRecord(modRecord)
    }
  }

  function enqueueSliceEvents(context, moduleDir, events) {
    if (events.length === 0) return
    enqueueBatch({
      groupKey: syncPartitionGroupKey(moduleDir, context.identityRecord),
      moduleDir,
      identityRecord: context.identityRecord,
      events
    })
  }

  function childIdOf(agent) {
    return String(agent?.id ?? agent?.session?.id ?? agent?.sessionId ?? '')
  }

  function messageTextOf(message) {
    if (!isPlainObject(message)) return ''
    const content = message.content
    if (typeof content === 'string') return content.slice(0, 16_384)
    if (!Array.isArray(content)) return ''
    const parts = []
    for (const part of content) {
      if (isPlainObject(part) && part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
      if (parts.length >= 8) break
    }
    return parts.join('\n').slice(0, 16_384)
  }

  function opaqueAttemptKey(attemptId) {
    return createHash('sha256').update(`attempt\u0000${String(attemptId ?? '')}`).digest('hex').slice(0, 32)
  }

  function dispatchKeyOf(taskBookPath, sha12) {
    return createHash('sha256').update(`dispatch\u0000${taskBookPath}\u0000${sha12}`).digest('hex').slice(0, 32)
  }

  /** The logical dispatch one pending registration belongs to; a re-dispatch replaces its predecessor. */
  function dispatchSlotKeyOf(dispatch) {
    return [dispatch.captureId, dispatch.sliceGeneration, dispatch.sliceId, dispatch.role, dispatch.stage,
      dispatch.part ?? '-', dispatch.round ?? '-'].join('|')
  }

  /**
   * The persistent grouping key of one delivery attempt.
   *
   * Every model call that answers the same attempt shares this key, so the statistics can tell two
   * dispatches of one role and round apart while repeated calls of one dispatch stay one trip. The
   * plan generation is part of it: a restarted plan starts its attempt numbers over.
   * @param sliceId - the Slice the attempt was registered in
   * @param sliceGeneration - plan generation of that Slice
   * @param attemptId - the delivery attempt number the module recorded
   * @returns the same shape of key the pending-dispatch path uses, or '' when the identity is incomplete
   */
  function deliveryDispatchKeyOf(sliceId, sliceGeneration, attemptId) {
    const slice = typeof sliceId === 'string' ? sliceId.trim() : ''
    const id = typeof attemptId === 'string' ? attemptId.trim() : ''
    if (slice === '' || id === '') return ''
    const generation = Number.isSafeInteger(sliceGeneration) && sliceGeneration >= 1 ? sliceGeneration : 1
    return dispatchKeyOf(`delivery:${slice}`, `${generation}:${id}`)
  }

  /**
   * The run the module itself already bound to one delivery attempt, or null.
   *
   * The observer never guesses from a role, a moment or the text of a message: the published module
   * record has to name this very attempt, still be running, and name exactly the run the caller hands
   * over (parent session, child session, run id and the accepted message). Anything else stays
   * unbound, which the statistics layer reports as missing evidence instead of a made-up trip.
   * @param options - `{ moduleDir, modRecord, sliceId, attemptId, run, taskId }`
   * @returns the binding record, or null
   */
  function deliveryBindingOf({ moduleDir, modRecord, sliceId, attemptId, run, taskId = '' }) {
    if (!isPlainObject(run)) return null
    const slice = (Array.isArray(modRecord?.slices) ? modRecord.slices : [])
      .find((item) => item?.id === sliceId)
    if (!isTeamDelivery(slice)) return null
    const attempts = Array.isArray(slice.deliveryV2.attempts) ? slice.deliveryV2.attempts : []
    const attempt = attempts.find((item) => String(item?.attemptId ?? '').trim() === attemptId)
    if (attempt === undefined) return null
    if (taskId !== '' && String(attempt.taskId ?? '').trim() !== taskId) return null
    if (String(attempt.status ?? '').trim() !== 'running') return null
    const channel = String(attempt.channel ?? '').trim()
    if (channel !== '' && channel !== 'builtin') return null
    const stored = isPlainObject(attempt.hostStart) ? attempt.hostStart : null
    if (stored === null) return null
    for (const field of ['parentSessionId', 'childId', 'runId', 'messageId']) {
      const offered = typeof run[field] === 'string' ? run[field].trim() : ''
      if (offered === '' || offered !== String(stored[field] ?? '').trim()) return null
    }
    const role = String(attempt.role ?? '').trim()
    const stage = String(attempt.stage ?? '').trim()
    if (!ROLE_SET.has(role) || !ROLE_STAGE_SET.has(stage)) return null
    const context = captureContextOf(moduleDir, modRecord, sliceId)
    if (context === null) return null
    const part = attempt.part === null || attempt.part === undefined ? null : safeSliceId(attempt.part)
    if (attempt.part !== null && attempt.part !== undefined && part === null) return null
    const round = Number.isSafeInteger(attempt.round) && attempt.round >= 1 ? attempt.round : null
    const dispatchKey = deliveryDispatchKeyOf(sliceId, context.sliceGeneration, attemptId)
    if (dispatchKey === '') return null
    return {
      role,
      stage,
      part,
      round,
      sliceId: safeSliceId(sliceId),
      captureId: context.capture.id,
      sliceGeneration: context.sliceGeneration,
      revision: context.revision,
      moduleDir,
      identityRecord: context.identityRecord,
      // The activation identity of the run the module recorded: two activations of one child session
      // are two different runs, so the in-flight and the settled keys both carry it.
      activationRunId: String(stored.runId).trim(),
      dispatchKey,
      deliveryAttemptId: attemptId,
      deliveryTaskId: String(attempt.taskId ?? '').trim(),
      parentSessionId: String(stored.parentSessionId).trim(),
      childId: String(stored.childId).trim(),
      messageId: String(stored.messageId).trim(),
      boundAt: Date.now()
    }
  }

  /** Remember that one pending dispatch vanished before its child could prove its execution. */
  function recordLostDispatchGap(dispatch) {
    if (typeof dispatch?.captureId !== 'string' || dispatch.captureId === '') return
    if (!isPlainObject(dispatch.identityRecord)) return
    recordPendingGaps(
      syncPartitionGroupKey(dispatch.moduleDir, dispatch.identityRecord),
      [{ captureId: dispatch.captureId }]
    )
  }

  /**
   * The grouping key one external delivery attempt contributes, or null when the record cannot prove it.
   *
   * The published module record is the only source here: the attempt has to be an external one that
   * really ran (its runner-reported job and boundaries are recorded) and, when the caller names a
   * dispatch, the run has to be about exactly that dispatch. A missing or unreadable record is a gap,
   * never a guessed grouping by role, time or name.
   * @param options - `{ modRecord, sliceId, attemptId, dispatchId }`
   * @returns `{ dispatchKey }`, or null
   */
  function deliveryExternalBindingOf({ modRecord, sliceId, attemptId, dispatchId = '' }) {
    const wantedSlice = typeof sliceId === 'string' ? sliceId.trim() : ''
    const wantedAttempt = typeof attemptId === 'string' ? attemptId.trim() : ''
    if (wantedSlice === '' || wantedAttempt === '') return null
    const slice = (Array.isArray(modRecord?.slices) ? modRecord.slices : [])
      .find((item) => String(item?.id ?? '').trim() === wantedSlice)
    if (!isTeamDelivery(slice)) return null
    const attempts = Array.isArray(slice.deliveryV2.attempts) ? slice.deliveryV2.attempts : []
    const attempt = attempts.find((item) => String(item?.attemptId ?? '').trim() === wantedAttempt)
    if (attempt === undefined) return null
    if (String(attempt.channel ?? '').trim() !== 'external') return null
    const status = String(attempt.status ?? '').trim()
    if (status !== 'running' && status !== 'received') return null
    const run = externalRunOf(attempt)
    if (run === null) return null
    const wantedDispatch = typeof dispatchId === 'string' ? dispatchId.trim() : ''
    if (wantedDispatch !== '' && run.dispatchId !== wantedDispatch) return null
    const dispatchKey = deliveryDispatchKeyOf(wantedSlice, sliceGenerationOf(modRecord, slice), wantedAttempt)
    if (dispatchKey === '') return null
    return { dispatchKey }
  }

  /**
   * Remember that the model calls of one delivery attempt could not be attributed to it.
   *
   * The delivery path never guesses a binding from a role or a message text, so an attempt it cannot
   * bind leaves its calls out of the numbers. That missing evidence is recorded through the same capture
   * gap the pending-dispatch loss uses, so the Slice reads as partial instead of showing a complete
   * number that silently dropped calls.
   * @param binding - one verified delivery binding, or `{ moduleDir, modRecord, sliceId }`
   */
  function recordDeliveryGap(options) {
    const value = isPlainObject(options) ? options : {}
    if (typeof value.captureId === 'string' && value.captureId !== '' && isPlainObject(value.identityRecord)
      && typeof value.moduleDir === 'string') {
      recordPendingGaps(
        syncPartitionGroupKey(value.moduleDir, value.identityRecord),
        [{ captureId: value.captureId }]
      )
      return
    }
    const context = captureContextOf(
      typeof value.moduleDir === 'string' ? value.moduleDir : '',
      value.modRecord,
      typeof value.sliceId === 'string' ? value.sliceId.trim() : ''
    )
    if (context === null) return
    recordPendingGaps(
      syncPartitionGroupKey(value.moduleDir, context.identityRecord),
      [{ captureId: context.capture.id }]
    )
  }

  function rememberSettlement(childId, settlement) {
    const list = recentSettlements.get(childId) ?? []
    list.push(settlement)
    while (list.length > 8) list.shift()
    recentSettlements.set(childId, list)
  }

  /**
   * Take the committed settlement one attempt's end frame answers.
   *
   * The host hands the sequence of the committed event the frame produced, so the match is by that
   * sequence and then re-checked against turn and step; a mismatched frame is a gap rather than a
   * guess. Only a host that publishes no sequence falls back to the turn/step pair.
   * @param childId - published child id
   * @param attempt - attempt being closed
   * @param outcomeSeq - committed event sequence, or null
   * @returns the settlement, or null when nothing proves it
   */
  function takeSettlement(childId, attempt, outcomeSeq) {
    const list = recentSettlements.get(childId)
    if (!Array.isArray(list) || list.length === 0) return null
    if (Number.isSafeInteger(outcomeSeq)) {
      const index = list.findIndex((item) => item.seq === outcomeSeq)
      if (index < 0) return null
      const candidate = list[index]
      const turnAgrees = candidate.turn === null || attempt.turn === null || candidate.turn === attempt.turn
      const stepAgrees = candidate.step === null || attempt.step === null || candidate.step === attempt.step
      if (!turnAgrees || !stepAgrees) return null
      return list.splice(index, 1)[0]
    }
    const index = list.findIndex((item) => item.turn === attempt.turn && item.step === attempt.step)
    if (index < 0) return null
    return list.splice(index, 1)[0]
  }

  function recordPendingGaps(groupKey, events) {
    if (!Array.isArray(events) || events.length === 0) return
    let set = pendingGapCapturesByGroup.get(groupKey)
    if (set === undefined) {
      if (pendingGapCapturesByGroup.size >= LIMITS.captureBindings * 2) {
        const oldest = pendingGapCapturesByGroup.keys().next().value
        if (oldest !== undefined) pendingGapCapturesByGroup.delete(oldest)
      }
      set = new Set()
      pendingGapCapturesByGroup.set(groupKey, set)
    }
    for (const ev of events) {
      const capId = safeCaptureId(ev?.captureId)
      if (capId !== null && set.size < LIMITS.slices) set.add(capId)
    }
    if (set.size === 0) pendingGapCapturesByGroup.delete(groupKey)
  }

  function clearFlushedGaps(groupKey, flushedIds) {
    if (!Array.isArray(flushedIds) || flushedIds.length === 0) return
    const set = pendingGapCapturesByGroup.get(groupKey)
    if (set === undefined) return
    for (const id of flushedIds) set.delete(id)
    if (set.size === 0) pendingGapCapturesByGroup.delete(groupKey)
  }

  function setBinding(moduleDirKey, value) {
    if (bindings.has(moduleDirKey)) bindings.delete(moduleDirKey)
    bindings.set(moduleDirKey, value)
    while (bindings.size > LIMITS.captureBindings) {
      const oldest = bindings.keys().next().value
      if (oldest === undefined) break
      bindings.delete(oldest)
    }
  }

  function scheduleDrain() {
    if (disposed || scheduled !== null || queue.length === 0) return
    scheduled = setTimeout(() => {
      scheduled = null
      pumpQueue()
    }, 0)
    if (typeof scheduled.unref === 'function') scheduled.unref()
  }

  function enqueueBatch(batch) {
    if (disposed || !Array.isArray(batch?.events) || batch.events.length === 0) return
    if (invalidatedGroups.has(batch.groupKey)) return
    const available = LIMITS.capturePendingWrites - queuedEvents
    if (available <= 0) {
      droppedEvents += batch.events.length
      droppedBatches += 1
      recordPendingGaps(batch.groupKey, batch.events)
      return
    }
    const accepted = batch.events.length <= available ? batch.events : batch.events.slice(0, available)
    if (accepted.length < batch.events.length) {
      droppedEvents += batch.events.length - accepted.length
      droppedBatches += 1
      recordPendingGaps(batch.groupKey, batch.events.slice(accepted.length))
    }
    const last = queue.length > 0 ? queue[queue.length - 1] : null
    if (last !== null && last.groupKey === batch.groupKey && !disposed) {
      last.events.push(...accepted)
    } else {
      queue.push({ ...batch, events: accepted })
    }
    queuedEvents += accepted.length
    scheduleDrain()
  }

  async function processOneBatch(batch) {
    if (disposed || invalidatedGroups.has(batch.groupKey)) return
    const prevChain = partitionChains.get(batch.groupKey) ?? Promise.resolve()
    const run = prevChain.catch(() => {}).then(async () => {
      if (disposed || invalidatedGroups.has(batch.groupKey)) return
      const resolved = await resolvePartitionIdentity({
        moduleDir: batch.moduleDir,
        record: batch.identityRecord
      })
      if (!resolved.ok) {
        recordPendingGaps(batch.groupKey, batch.events)
        return
      }
      if (disposed || invalidatedGroups.has(batch.groupKey)) return
      const gapCaptures = [...(pendingGapCapturesByGroup.get(batch.groupKey) ?? [])]
      const res = await appendPartitionEvents({
        dshHome,
        partitionKey: resolved.partitionKey,
        identity: resolved.identity,
        events: batch.events,
        gapCaptures,
        lockWaitMs
      })
      if (res.ok) {
        clearFlushedGaps(batch.groupKey, gapCaptures)
      } else {
        recordPendingGaps(batch.groupKey, batch.events)
        if (typeof onError === 'function') {
          try {
            onError(res)
          } catch {
            /* diagnostic hook failures stay isolated */
          }
        }
      }
    }).catch((error) => {
      recordPendingGaps(batch.groupKey, batch.events)
      if (typeof onError === 'function') {
        try {
          onError({ ok: false, reason: error?.code ?? 'unexpected' })
        } catch {
          /* ignored */
        }
      }
    })
    partitionChains.set(batch.groupKey, run)
    activeWorkers.add(run)
    activeWriteCount += 1
    try {
      await run
    } finally {
      activeWriteCount -= 1
      activeWorkers.delete(run)
      if (partitionChains.get(batch.groupKey) === run) partitionChains.delete(batch.groupKey)
      if (!disposed) pumpQueue()
    }
  }

  function pumpQueue() {
    while (!disposed && activeWriteCount < LIMITS.captureConcurrentWrites && queue.length > 0) {
      const next = queue.shift()
      queuedEvents = Math.max(0, queuedEvents - next.events.length)
      void processOneBatch(next)
    }
  }

  /**
   * Wait until all currently queued and in-flight background partition writes settle.
   * Used only by host tests and controlled shutdown; foreground actions never await it.
   */
  async function flush() {
    if (scheduled !== null) {
      clearTimeout(scheduled)
      scheduled = null
    }
    while (!disposed && (queue.length > 0 || activeWorkers.size > 0)) {
      pumpQueue()
      if (activeWorkers.size > 0) {
        await Promise.allSettled([...activeWorkers])
      } else {
        break
      }
    }
  }

  function clearModule(moduleDir, { dropQueued = false } = {}) {
    if (typeof moduleDir !== 'string' || moduleDir.trim() === '') return
    const key = pathKey(moduleDir)
    const existing = bindings.get(key)
    if (existing !== undefined && dropQueued) {
      invalidatedGroups.add(existing.groupKey)
      // Cap invalidated set so long-lived hosts stay bounded while isolating old generations.
      while (invalidatedGroups.size > LIMITS.captureBindings * 2) {
        const first = invalidatedGroups.values().next().value
        if (first === undefined) break
        invalidatedGroups.delete(first)
      }
    }
    bindings.delete(key)
    if (dropQueued) {
      dropRoleBindingState((value) => pathKey(value.moduleDir ?? '') === key)
      const targetPrefix = `${JSON.stringify([key])}`.slice(0, -1)
      let remaining = 0
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i].groupKey.startsWith(targetPrefix)) {
          queue.splice(i, 1)
        } else {
          remaining += queue[i].events.length
        }
      }
      for (const groupKey of pendingGapCapturesByGroup.keys()) {
        if (groupKey.startsWith(targetPrefix)) pendingGapCapturesByGroup.delete(groupKey)
      }
      queuedEvents = remaining
    }
  }

  function dispose() {
    disposed = true
    if (scheduled !== null) {
      clearTimeout(scheduled)
      scheduled = null
    }
    queue.length = 0
    queuedEvents = 0
    bindings.clear()
    pendingGapCapturesByGroup.clear()
  }

  const observer = {
    onModuleCommitted({ moduleDir, preModule, postModule, at } = {}) {
      if (disposed || typeof moduleDir !== 'string' || moduleDir.trim() === '' || !isPlainObject(postModule)) {
        return
      }
      const modKey = pathKey(moduleDir)
      const groupKey = syncPartitionGroupKey(moduleDir, postModule)
      const existing = bindings.get(modKey)
      const postRev = Number.isSafeInteger(postModule.revision) ? postModule.revision : null
      if (postRev === null) return

      let preBinding = null
      let effectivePre = isPlainObject(preModule) ? preModule : null
      if (existing !== undefined && existing.groupKey === groupKey) {
        if (postRev <= existing.revision) return
        const callerPreRev = effectivePre !== null && Number.isSafeInteger(effectivePre.revision)
          ? effectivePre.revision
          : 0
        if (existing.revision >= callerPreRev) {
          preBinding = existing.state
          effectivePre = null
        }
      }

      const { events, bindingState } = diffCommittedModule({
        preBinding,
        preModule: effectivePre,
        postModule,
        at
      })
      setBinding(modKey, {
        groupKey,
        revision: postRev,
        state: bindingState
      })
      if (events.length > 0) {
        enqueueBatch({
          groupKey,
          moduleDir,
          identityRecord: minimalIdentityRecord(postModule),
          events
        })
      }
    },

    recordExecutions({ moduleDir, module: modRecord, sliceId, events } = {}) {
      if (disposed || typeof moduleDir !== 'string' || !isPlainObject(modRecord) || !Array.isArray(events)) {
        return
      }
      const slice = (Array.isArray(modRecord.slices) ? modRecord.slices : []).find((s) => s?.id === sliceId)
      const capture = validCaptureOf(slice)
      const validSliceId = safeSliceId(sliceId)
      const revision = Number.isSafeInteger(modRecord.revision) && modRecord.revision >= 1 ? modRecord.revision : null
      if (capture === null || validSliceId === null || revision === null) return
      const sliceGeneration = sliceGenerationOf(modRecord, slice)

      const out = []
      for (const item of events) {
        if (!isPlainObject(item) || item.spawned !== true) continue
        const startedAt = safeCanonicalIso(item.startedAt)
        const endedAt = safeCanonicalIso(item.endedAt)
        if (startedAt === null || endedAt === null) continue
        if (typeof item.durationMs !== 'number' || !Number.isFinite(item.durationMs) || item.durationMs < 0) continue
        const checkNum = Number.isSafeInteger(item.check) && item.check >= 1 ? item.check : null
        const cmdIndex = Number.isSafeInteger(item.cmdIndex) && item.cmdIndex >= 0 ? item.cmdIndex : null
        const attempt = typeof item.attemptKey === 'string' && /^[A-Za-z0-9._-]{1,48}$/.test(item.attemptKey)
          ? item.attemptKey
          : 'fg'
        const status = item.timedOut === true
          ? EXECUTION_STATUSES.timedOut
          : (item.cancelled === true
            ? EXECUTION_STATUSES.cancelled
            : (item.passed === true ? EXECUTION_STATUSES.passed : EXECUTION_STATUSES.failed))
        const verifKind = item.verifKind === 'build' || item.verifKind === 'test' || item.verifKind === 'other'
          ? item.verifKind
          : null
        const key = typeof item.key === 'string' && /^[A-Za-z0-9:._-]{1,192}$/.test(item.key)
          ? item.key
          : `ex:${capture.id}:${checkNum ?? 0}:${attempt}:${cmdIndex ?? out.length}`
        out.push({
          key,
          kind: CAPTURE_EVENT_KINDS.execution,
          sliceId: validSliceId,
          captureId: capture.id,
          sliceGeneration,
          revision,
          spawned: true,
          stage: item.stage && Object.values(PHASE_STAGES).includes(item.stage) ? item.stage : PHASE_STAGES.check,
          role: item.role && Object.values(ACTOR_ROLES).includes(item.role) ? item.role : ACTOR_ROLES.lead,
          source: item.source && Object.values(EXECUTION_SOURCES).includes(item.source)
            ? item.source
            : EXECUTION_SOURCES.command,
          status,
          startedAt,
          endedAt,
          durationMs: Math.round(item.durationMs),
          ...(item.part ? { part: item.part } : {}),
          ...(checkNum !== null ? { check: checkNum } : {}),
          ...(cmdIndex !== null ? { cmdIndex } : {}),
          ...(verifKind !== null ? { verifKind } : {})
        })
      }
      if (out.length > 0) {
        enqueueBatch({
          groupKey: syncPartitionGroupKey(moduleDir, modRecord),
          moduleDir,
          identityRecord: minimalIdentityRecord(modRecord),
          events: out
        })
      }
    },

    recordLeadWork({ moduleDir, module: modRecord, sliceId, work, stage, startedAt, endedAt, durationMs, part, round, check, keySuffix } = {}) {
      if (disposed || typeof moduleDir !== 'string' || !isPlainObject(modRecord)) return
      const slice = (Array.isArray(modRecord.slices) ? modRecord.slices : []).find((s) => s?.id === sliceId)
      const capture = validCaptureOf(slice)
      const validSliceId = safeSliceId(sliceId)
      const revision = Number.isSafeInteger(modRecord.revision) && modRecord.revision >= 1 ? modRecord.revision : null
      if (capture === null || validSliceId === null || revision === null) return
      const startIso = safeCanonicalIso(startedAt)
      const endIso = safeCanonicalIso(endedAt)
      if (startIso === null || endIso === null) return
      if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return
      const suffix = String(keySuffix ?? `${work}:${revision}`).replace(/[^A-Za-z0-9:._-]/g, '').slice(0, 64)
      const event = {
        key: `lw:${capture.id}:${work}:${suffix || revision}`,
        kind: CAPTURE_EVENT_KINDS.leadWork,
        sliceId: validSliceId,
        captureId: capture.id,
        sliceGeneration: sliceGenerationOf(modRecord, slice),
        revision,
        stage,
        work,
        startedAt: startIso,
        endedAt: endIso,
        durationMs: Math.round(durationMs),
        ...(part ? { part } : {}),
        ...(Number.isSafeInteger(round) && round >= 0 ? { round } : {}),
        ...(Number.isSafeInteger(check) && check >= 1 ? { check } : {})
      }
      enqueueBatch({
        groupKey: syncPartitionGroupKey(moduleDir, modRecord),
        moduleDir,
        identityRecord: minimalIdentityRecord(modRecord),
        events: [event]
      })
    },

    /**
     * Remember one role dispatch this plugin really handed out, so the child's task input can prove
     * which part/round/stage its model attempts belong to. This stays in memory: the task book path and
     * fingerprint are only compared against the short instruction the Lead forwards.
     * @param descriptor - `{ moduleDir, module, sliceId, role, stage, part, round, taskBookPath, sha12,
     *   parentSessionId, at }`
     */
    registerRoleDispatch({
      moduleDir, module: modRecord, sliceId, role, stage, part = null, round = null,
      taskBookPath, sha12, parentSessionId = '', at = null,
      deliveryAttemptId = '', deliveryTaskId = '', deliveryRun = null
    } = {}) {
      if (disposed) return
      // A delivery attempt is observed through the run the module already bound to it, never through the
      // text of a dispatch message: two attempts of one role and round may quote the same task book, so
      // only the proven run tells the model calls of one attempt from the other. An attempt whose run
      // does not match the record stays unbound and is reported as missing evidence.
      const recordedAttemptId = typeof deliveryAttemptId === 'string' ? deliveryAttemptId.trim() : ''
      if (recordedAttemptId !== '') {
        // A V2 delivery never falls back to the old task-book text slot: a text match cannot tell two
        // attempts of one role and round apart, so a run that cannot be verified is missing evidence,
        // not a reason to bind the child the old way.
        if (!DELIVERY_ATTEMPT_PATTERN.test(recordedAttemptId)) return
        const verified = isPlainObject(deliveryRun)
          ? deliveryBindingOf({
            moduleDir,
            modRecord,
            sliceId: typeof sliceId === 'string' ? sliceId.trim() : '',
            attemptId: recordedAttemptId,
            run: deliveryRun,
            taskId: typeof deliveryTaskId === 'string' ? deliveryTaskId.trim() : ''
          })
          : null
        if (verified === null) {
          recordDeliveryGap({ moduleDir, modRecord, sliceId })
          return
        }
        rememberBounded(deliveryBindings, verified.childId, verified, LIMITS.roleBindings)
        return
      }
      if (!ROLE_SET.has(role) || !ROLE_STAGE_SET.has(stage)) return
      if (typeof taskBookPath !== 'string' || taskBookPath.trim() === '') return
      const fingerprint = typeof sha12 === 'string' ? sha12.trim().toLowerCase() : ''
      if (!DISPATCH_SHA12_PATTERN.test(fingerprint)) return
      const validPart = part === null || part === undefined ? null : safeSliceId(part)
      if (part !== null && part !== undefined && validPart === null) return
      const validRound = Number.isSafeInteger(round) && round >= 1 ? round : null
      const context = captureContextOf(moduleDir, modRecord, sliceId)
      if (context === null) return
      const parent = typeof parentSessionId === 'string' ? parentSessionId.trim() : ''
      const dispatchAt = safeCanonicalIso(at) ?? safeCanonicalIso(modRecord.updatedAt) ?? null
      const record = {
        role,
        stage,
        part: validPart,
        round: validRound,
        sliceId: safeSliceId(sliceId),
        captureId: context.capture.id,
        sliceGeneration: context.sliceGeneration,
        revision: context.revision,
        moduleDir,
        identityRecord: context.identityRecord,
        taskBookPath: taskBookPath.trim(),
        sha12: fingerprint,
        parentSessionId: parent,
        at: dispatchAt,
        registeredAtMs: Date.now()
      }
      // A pending registration is memory only: a replaced task book of the same logical dispatch, an
      // expired one, or the oldest entry under the cap must never block a new legitimate dispatch. Each
      // one dropped before its child claimed it leaves that Slice's evidence short, so the loss is
      // remembered instead of silently swallowing the later execution.
      const slot = dispatchSlotKeyOf(record)
      for (const [key, dispatch] of [...roleDispatches.entries()]) {
        if (dispatchSlotKeyOf(dispatch) !== slot) continue
        roleDispatches.delete(key)
      }
      const now = Date.now()
      for (const [key, dispatch] of [...roleDispatches.entries()]) {
        if (now - dispatch.registeredAtMs < ROLE_DISPATCH_TTL_MS) continue
        roleDispatches.delete(key)
        recordLostDispatchGap(dispatch)
      }
      while (roleDispatches.size >= LIMITS.roleDispatches) {
        const oldestKey = roleDispatches.keys().next().value
        if (oldestKey === undefined) break
        const oldest = roleDispatches.get(oldestKey)
        roleDispatches.delete(oldestKey)
        if (oldest !== undefined) recordLostDispatchGap(oldest)
      }
      rememberBounded(roleDispatches, dispatchKeyOf(record.taskBookPath, fingerprint), record, LIMITS.roleDispatches)
    },

    /** A published child appeared; remember its direct creator so a claimed task input can be judged. */
    onSubagentStart(info = {}) {
      if (disposed || !isPlainObject(info)) return
      const childId = typeof info.id === 'string' ? info.id : ''
      if (childId === '') return
      const parentSessionId = typeof info.parentSessionId === 'string' ? info.parentSessionId : ''
      rememberBounded(childParents, childId, {
        parentSessionId,
        local: info.local === true,
        runId: typeof info.runId === 'string' ? info.runId : '',
        at: Date.now()
      }, LIMITS.roleBindings)
      // A new activation of a child session is a new run: a delivery binding that named the old run
      // must not keep the model calls of the new one under that attempt number.
      const delivery = deliveryBindings.get(childId)
      if (delivery !== undefined && typeof info.runId === 'string' && info.runId.trim() !== ''
        && delivery.activationRunId !== info.runId.trim()) {
        // The attempt expected calls from the old activation, and the new one is not its run: those
        // calls are missing evidence for that attempt, not a second measurement under its number.
        recordDeliveryGap(delivery)
        deliveryBindings.delete(childId)
      }
      childBindings.delete(childId)
      for (const [key, attempt] of [...openAttempts.entries()]) {
        if (attempt.childId === childId) openAttempts.delete(key)
      }
      recentSettlements.delete(childId)
    },

    /** A published child settled; its binding and any unfinished attempt can no longer be attributed. */
    onSubagentEnd(info = {}) {
      if (disposed || !isPlainObject(info)) return
      const childId = typeof info.id === 'string' ? info.id : ''
      if (childId === '') return
      childParents.delete(childId)
      childBindings.delete(childId)
      deliveryBindings.delete(childId)
      for (const [key, attempt] of [...openAttempts.entries()]) {
        if (attempt.childId === childId) openAttempts.delete(key)
      }
      recentSettlements.delete(childId)
    },

    /**
     * A child claimed the short task-input message. A dispatch instruction this plugin handed out binds
     * the child to its stage/part/round; no match or two matches leave it unbound instead of reusing a
     * previous instruction.
     */
    onInboxClaimed({ agent, message, turn } = {}) {
      if (disposed) return
      const childId = childIdOf(agent)
      if (childId === '') return
      childBindings.delete(childId)
      const parent = childParents.get(childId)
      if (parent === undefined) return
      const text = messageTextOf(message)
      if (text === '') return
      const candidates = []
      for (const dispatch of roleDispatches.values()) {
        if (dispatch.parentSessionId !== '' && dispatch.parentSessionId !== parent.parentSessionId) continue
        if (!text.includes(dispatch.taskBookPath)) continue
        if (!text.includes(dispatch.sha12)) continue
        candidates.push(dispatch)
      }
      if (candidates.length !== 1) return
      const bound = candidates[0]
      for (const [key, dispatch] of [...roleDispatches.entries()]) {
        if (dispatch === bound) roleDispatches.delete(key)
      }
      rememberBounded(childBindings, childId, {
        ...bound,
        // The activation runId is unique per published child activation: a cold-resumed child keeps its
        // session id but starts a new one, so attempt ids alone cannot identify an attempt across them.
        activationRunId: typeof parent.runId === 'string' ? parent.runId : '',
        // Opaque identity of this dispatch: every model attempt the child makes while answering it shares
        // it, so the read side can tell one trip's repeated attempts from a second trip.
        dispatchKey: dispatchKeyOf(bound.taskBookPath, bound.sha12),
        claimedTurn: Number.isSafeInteger(turn) ? turn : null,
        boundAt: Date.now()
      }, LIMITS.roleBindings)
    },

    /** Remember the outcome of one durable assistant settlement for a bound child (memory only). */
    onSessionEvent(session, event) {
      if (disposed || !isPlainObject(event)) return
      const childId = String(session?.id ?? session?.sessionId ?? '')
      if (childId === '' || (!childBindings.has(childId) && !deliveryBindings.has(childId))) return
      const data = isPlainObject(event.data) ? event.data : null
      if (data === null) return
      // The committed event's own sequence is what a later `assistant-stream` end frame names, so it is
      // kept with the settlement. The usage and the route come from the committed message itself: a
      // missing one stays a gap instead of being borrowed from another turn.
      const seq = Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : null
      if (event.type === 'assistant/message') {
        rememberSettlement(childId, {
          turn: Number.isSafeInteger(data.turn) ? data.turn : null,
          step: Number.isSafeInteger(data.step) ? data.step : null,
          seq,
          interrupted: data.interrupted === true,
          usage: tokenUsageOf(data.usage),
          route: routeOfMessage(data.message)
        })
      } else if (event.type === 'assistant/attempt') {
        rememberSettlement(childId, {
          turn: Number.isSafeInteger(data.turn) ? data.turn : null,
          step: Number.isSafeInteger(data.step) ? data.step : null,
          seq,
          interrupted: true,
          usage: {},
          route: null
        })
      }
    },

    /**
     * Observe one model attempt of a bound child: the start frame opens it and the committed end frame
     * closes it into a sidecar execution event. Chunks are never inspected; an abandoned end, an
     * unbound child or an attempt without a start stays a gap.
     */
    onAssistantStream({ agent, frame } = {}) {
      if (disposed || !isPlainObject(frame)) return
      const childId = childIdOf(agent)
      // A delivery attempt proven by the module record is preferred over the pending text match: its
      // run identity is the one the host already bound to that attempt number.
      const binding = deliveryBindings.get(childId) ?? childBindings.get(childId)
      if (binding === undefined) return
      const attemptId = typeof frame.attemptId === 'string' ? frame.attemptId : ''
      if (attemptId === '' || attemptId.length > 256) return
      if (frame.type === 'start') {
        // Without the activation identity a cold-resumed child's attempt could collide with the attempt
        // of an earlier activation; that is a gap, not a guessed binding.
        if (typeof binding.activationRunId !== 'string' || binding.activationRunId === '') return
        // The host already published another run for this child: the frames of that activation are not
        // the ones the attempt was bound to, so they stay a gap instead of being counted.
        const parent = childParents.get(childId)
        if (parent !== undefined && typeof parent.runId === 'string' && parent.runId !== ''
          && parent.runId !== binding.activationRunId) {
          if (deliveryBindings.get(childId) === binding) recordDeliveryGap(binding)
          return
        }
        // A replayed start of an already settled attempt must not turn into a second measurement with
        // the same identity, and a repeated start of an attempt that is still open must not reset its
        // own start time: both are deduplicated by the same activation/attempt key, which is also what
        // the settled side uses.
        const attemptIdentity = `${binding.activationRunId}\u0000${attemptId}`
        if (completedAttempts.has(attemptIdentity)) return
        if (openAttempts.has(attemptIdentity)) return
        rememberBounded(openAttempts, attemptIdentity, {
          binding,
          childId,
          attemptId,
          attemptIdentity,
          startedAtMs: Date.now(),
          turn: Number.isSafeInteger(frame.turn) ? frame.turn : null,
          step: Number.isSafeInteger(frame.step) ? frame.step : null
        }, LIMITS.roleBindings)
        return
      }
      if (frame.type !== 'end') return
      const attempt = openAttempts.get(`${binding.activationRunId}\u0000${attemptId}`)
      if (attempt === undefined) return
      openAttempts.delete(`${binding.activationRunId}\u0000${attemptId}`)
      const outcome = isPlainObject(frame.outcome) ? frame.outcome : null
      if (outcome === null || outcome.kind !== 'committed') return
      const outcomeSeq = Number.isSafeInteger(outcome.seq) && outcome.seq >= 0 ? outcome.seq : null
      const settlement = takeSettlement(childId, attempt, outcomeSeq)
      const status = outcome.eventType === 'assistant/message'
        ? (settlement?.interrupted === true ? EXECUTION_STATUSES.cancelled : EXECUTION_STATUSES.passed)
        : EXECUTION_STATUSES.failed
      const endedAtMs = Math.max(attempt.startedAtMs, Date.now())
      const attemptKey = opaqueAttemptKey(attempt.attemptIdentity)
      if (!ATTEMPT_KEY_PATTERN.test(attemptKey)) return
      rememberBounded(completedAttempts, attempt.attemptIdentity, true, LIMITS.roleBindings)
      const attemptBinding = attempt.binding
      // Only the committed settlement of this very attempt may state its usage and route. A model call
      // the host never settled keeps its call and its run time, and says the rest is unknown.
      const usage = settlement !== undefined && settlement !== null && isPlainObject(settlement.usage)
        ? settlement.usage
        : {}
      const route = settlement?.route ?? null
      enqueueSliceEvents(attemptBinding, attemptBinding.moduleDir, [{
        key: `role:${attemptBinding.captureId}:${attemptKey}`,
        kind: CAPTURE_EVENT_KINDS.execution,
        sliceId: attemptBinding.sliceId,
        captureId: attemptBinding.captureId,
        sliceGeneration: attemptBinding.sliceGeneration,
        revision: attemptBinding.revision,
        spawned: true,
        stage: attemptBinding.stage,
        role: attemptBinding.role,
        source: EXECUTION_SOURCES.builtIn,
        status,
        startedAt: new Date(attempt.startedAtMs).toISOString(),
        endedAt: new Date(endedAtMs).toISOString(),
        durationMs: endedAtMs - attempt.startedAtMs,
        attemptKey,
        ...usage,
        ...(route === null ? {} : { provider: route.provider, model: route.model }),
        ...(typeof attemptBinding.dispatchKey === 'string' && attemptBinding.dispatchKey !== ''
          ? { dispatchKey: attemptBinding.dispatchKey }
          : {}),
        ...(attemptBinding.part !== null ? { part: attemptBinding.part } : {}),
        ...(attemptBinding.round !== null ? { round: attemptBinding.round } : {})
      }])
    },

    /**
     * Record one external role execution from the runner's own boundaries (never the whole job).
     * @param options - `{ moduleDir, module, sliceId, role, stage, part, round, source, status,
     *   startedAt, endedAt, dispatchId, deliveryAttemptId, usage, costUsd }`; `usage` and `costUsd` are
     *   the runner's own whitelisted numbers and are kept only when they are exactly that. A V2 attempt
     *   number is accepted only when the published module record already proves that very attempt ran
     *   this dispatch under this very job; an unprovable one is a gap, never a guessed grouping.
     */
    recordExternalExecution({
      moduleDir, module: modRecord, sliceId, role, stage, part = null, round = null,
      source, status, startedAt, endedAt, dispatchId = null, deliveryAttemptId = '', usage = null, costUsd = null
    } = {}) {
      if (disposed) return
      if (!ROLE_SET.has(role) || !ROLE_STAGE_SET.has(stage)) return
      if (!Object.values(EXECUTION_SOURCES).includes(source)) return
      if (!Object.values(EXECUTION_STATUSES).includes(status)) return
      const startIso = safeCanonicalIso(startedAt)
      const endIso = safeCanonicalIso(endedAt)
      if (startIso === null || endIso === null || Date.parse(endIso) < Date.parse(startIso)) return
      const context = captureContextOf(moduleDir, modRecord, sliceId)
      if (context === null) return
      const validPart = part === null || part === undefined ? null : safeSliceId(part)
      if (part !== null && part !== undefined && validPart === null) return
      const validRound = Number.isSafeInteger(round) && round >= 1 ? round : null
      const attemptId = typeof deliveryAttemptId === 'string' ? deliveryAttemptId.trim() : ''
      let dispatchKey = typeof dispatchId === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(dispatchId)
        ? dispatchId
        : String(Date.parse(startIso))
      if (attemptId !== '') {
        const verified = deliveryExternalBindingOf({
          modRecord, sliceId, attemptId, dispatchId: typeof dispatchId === 'string' ? dispatchId : ''
        })
        if (verified === null) {
          // The attempt number is the delivery grouping key: without the record proving this attempt
          // ran this dispatch, the run is a gap in the statistics rather than a trip under a guess.
          recordDeliveryGap({ moduleDir, modRecord, sliceId })
          return
        }
        dispatchKey = verified.dispatchKey
      }
      // A whole external run is not a model call count: its numbers are the runner's own report, kept
      // apart from the per-call evidence and never split into calls or per-class tokens here.
      const tokens = tokenUsageOf(usage)
      const cost = typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : null
      enqueueSliceEvents(context, moduleDir, [{
        key: `ext:${context.capture.id}:${role}:${opaqueAttemptKey(dispatchKey)}`,
        kind: CAPTURE_EVENT_KINDS.execution,
        sliceId: safeSliceId(sliceId),
        captureId: context.capture.id,
        sliceGeneration: context.sliceGeneration,
        revision: context.revision,
        spawned: true,
        stage,
        role,
        source,
        status,
        startedAt: startIso,
        endedAt: endIso,
        durationMs: Date.parse(endIso) - Date.parse(startIso),
        ...(attemptId === '' ? {} : { dispatchKey }),
        ...tokens,
        ...(cost === null ? {} : { costUsd: cost, costSource: 'sdk-reported' }),
        ...(validPart !== null ? { part: validPart } : {}),
        ...(validRound !== null ? { round: validRound } : {})
      }])
    },

    /**
     * Record completed logical rounds the flow just accepted (a fix delivery or a review receipt).
     * @param options - `{ moduleDir, module, sliceId, rounds }`; each round is
     *   `{ role, stage, part, round, result, at }`
     */
    recordRounds({ moduleDir, module: modRecord, sliceId, rounds } = {}) {
      if (disposed || !Array.isArray(rounds) || rounds.length === 0) return
      const context = captureContextOf(moduleDir, modRecord, sliceId)
      if (context === null) return
      const events = []
      for (const round of rounds) {
        if (!isPlainObject(round)) continue
        if (!ROLE_SET.has(round.role) || !ROUND_STAGE_SET.has(round.stage)) continue
        if (!Object.values(ROUND_RESULTS).includes(round.result)) continue
        if (!Number.isSafeInteger(round.round) || round.round < 1) continue
        const validPart = round.part === null || round.part === undefined ? null : safeSliceId(round.part)
        if (round.part !== null && round.part !== undefined && validPart === null) continue
        const at = safeCanonicalIso(round.at)
        if (at === null) continue
        events.push({
          key: `rd:${context.capture.id}:${round.role}:${round.stage}:${validPart ?? '-'}:${round.round}`,
          kind: CAPTURE_EVENT_KINDS.round,
          sliceId: safeSliceId(sliceId),
          captureId: context.capture.id,
          sliceGeneration: context.sliceGeneration,
          revision: context.revision,
          stage: round.stage,
          role: round.role,
          round: round.round,
          result: round.result,
          at,
          ...(validPart !== null ? { part: validPart } : {})
        })
        if (events.length >= LIMITS.slices) break
      }
      enqueueSliceEvents(context, moduleDir, events)
    },

    recordArtifacts({ moduleDir, module: modRecord, sliceId, items, at } = {}) {
      if (disposed || typeof moduleDir !== 'string' || !isPlainObject(modRecord) || !Array.isArray(items)) {
        return
      }
      const slice = (Array.isArray(modRecord.slices) ? modRecord.slices : []).find((s) => s?.id === sliceId)
      const capture = validCaptureOf(slice)
      const validSliceId = safeSliceId(sliceId)
      const revision = Number.isSafeInteger(modRecord.revision) && modRecord.revision >= 1 ? modRecord.revision : null
      if (capture === null || validSliceId === null || revision === null) return
      const recordedAt = safeCanonicalIso(at) ?? safeCanonicalIso(modRecord.updatedAt)
      if (recordedAt === null) return
      const sliceGeneration = sliceGenerationOf(modRecord, slice)

      const out = []
      for (const item of items) {
        if (!isPlainObject(item) || typeof item.relPath !== 'string' || item.relPath.trim() === '') continue
        if (!Number.isSafeInteger(item.bytes) || item.bytes < 0) continue
        const relPath = item.relPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
        const category = typeof item.category === 'string' && item.category !== ''
          ? item.category
          : categoryOf(relPath)
        out.push({
          key: `art:${capture.id}:${category}:${shortRelPathHash(relPath)}:r${revision}`,
          kind: CAPTURE_EVENT_KINDS.artifact,
          sliceId: validSliceId,
          captureId: capture.id,
          sliceGeneration,
          revision,
          category,
          relPath,
          bytes: item.bytes,
          at: recordedAt
        })
      }
      if (out.length > 0) {
        enqueueBatch({
          groupKey: syncPartitionGroupKey(moduleDir, modRecord),
          moduleDir,
          identityRecord: minimalIdentityRecord(modRecord),
          events: out
        })
      }
    },

    clearModule(moduleDir, opts) {
      clearModule(moduleDir, opts)
    }
  }

  return {
    observer,
    flush,
    clearModule,
    dispose,
    stats() {
      return {
        disposed,
        queuedBatches: queue.length,
        queuedEvents,
        activeWriteCount,
        bindingsCount: bindings.size,
        droppedEvents,
        droppedBatches
      }
    }
  }
}
