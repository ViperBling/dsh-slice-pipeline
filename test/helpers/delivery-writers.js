/**
 * Shared isolated-fixture writer evidence for the delivery-protocol tests.
 *
 * These helpers are test doubles, not a host implementation: every observation is marked
 * `isolated-fixture`, every path lives under `/tmp/slice-writer-fixture`, and no real probe runs. They
 * cover both the writer admission observations (register / start / handover) and the check stop-check
 * observations (target null), so the two delivery test files share one small fixture instead of keeping
 * two copies. The observation time follows the request time when the plugin sends one; a caller can
 * override it to exercise stale or out-of-order evidence.
 */

/** Trimmed text of one fixture field. */
function fixtureTextOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** The observation time for a request: the request's own time when present, else a real ISO time. */
function fixtureObservedAtOf(request) {
  const requestedAt = fixtureTextOf(request?.requestedAt)
  return requestedAt !== '' ? requestedAt : new Date().toISOString()
}

/** Isolated fixture roots for one writer identity; paths are never real project files. */
function fixtureWriterRootsOf(key) {
  const base = `/tmp/slice-writer-fixture/${String(key).replace(/[^A-Za-z0-9_.-]/g, '-')}`
  return { root: base, out: `${base}/out`, cache: `${base}/cache`, temp: `${base}/tmp` }
}

/** All write roots one isolated fixture execution reports. */
function fixtureWriterPathsOf(roots) {
  return [roots.root, roots.out, roots.cache, roots.temp]
}

/** The stable host execution identity the fixture reports for one writer identity. */
function fixtureWriterIdOf(key) {
  return `exec:${key}`
}

/** The fixture key behind one recorded execution identity, or an empty string. */
function fixtureKeyFromExecutionId(executionId) {
  const text = fixtureTextOf(executionId)
  return text.startsWith('exec:') ? text.slice('exec:'.length) : ''
}

/** The stable fixture key for one target request or target binding. */
function fixtureTargetKeyOf(target) {
  const fromExecution = fixtureKeyFromExecutionId(target?.executionId)
  if (fromExecution !== '') return fromExecution
  return `target-${fixtureTextOf(target?.sliceId)}-${fixtureTextOf(target?.taskId)}-${fixtureTextOf(target?.requestId) || fixtureTextOf(target?.attemptId)}`
}

/** The stable fixture key for one writer request; a recorded execution keeps the key it had as target. */
function fixtureBlockerKeyOf(writer) {
  const fromExecution = fixtureKeyFromExecutionId(writer?.executionId)
  if (fromExecution !== '') return fromExecution
  return `blocker-${fixtureTextOf(writer?.sliceId)}-${fixtureTextOf(writer?.attemptId)}`
}

/** One bounded isolated writer execution whose negative probe covers the given targets. */
function fixtureIsolatedExecutionOf(key, negativeTargets) {
  const roots = fixtureWriterRootsOf(key)
  return {
    complete: true,
    permissions: { readOnly: false, mode: 'bounded', writableRoots: [roots.root] },
    tools: { canWrite: true, restricted: true, backgroundCovered: true, uncovered: [] },
    roots: {
      realRoot: roots.root,
      outputRoots: [roots.out],
      cacheRoots: [roots.cache],
      tempRoots: [roots.temp],
      aliases: []
    },
    probes: {
      positive: {
        ok: true,
        wrote: true,
        target: `${roots.root}/own-marker`,
        before: { exists: false },
        after: { exists: true, sha256: 'own-marker-digest' },
        raw: 'isolated fixture positive probe'
      },
      negative: {
        ok: true,
        denied: true,
        targets: [...new Set(negativeTargets)].map((path) => ({
          path,
          denied: true,
          before: { exists: true, sha256: 'unchanged' },
          after: { exists: true, sha256: 'unchanged' }
        })),
        raw: 'isolated fixture negative probe'
      }
    }
  }
}

/** One ordinary single-writer execution after the other writers stopped. */
export function fixtureNormalExecutionOf(workspaceRoot) {
  return {
    complete: true,
    permissions: { readOnly: false, mode: 'full', writableRoots: [workspaceRoot] },
    tools: { canWrite: true, restricted: false, backgroundCovered: false, uncovered: ['shell'] },
    roots: { realRoot: workspaceRoot, outputRoots: [], cacheRoots: [], tempRoots: [], aliases: [] }
  }
}

/** One proven read-only execution. */
function fixtureReadOnlyExecutionOf(workspaceRoot) {
  return {
    complete: true,
    permissions: { readOnly: true, mode: 'read-only', writableRoots: [] },
    tools: { canWrite: false, restricted: true, backgroundCovered: true, uncovered: [] },
    roots: { realRoot: workspaceRoot, outputRoots: [], cacheRoots: [], tempRoots: [], aliases: [] }
  }
}

/** The binding fields one attempt or Slice entity carries in an observation. */
function fixtureEntityBaseOf(writer) {
  if (writer?.kind === 'slice') {
    return {
      kind: 'slice',
      sliceId: fixtureTextOf(writer.sliceId),
      planGeneration: writer.planGeneration,
      ...(fixtureTextOf(writer.pendingCheckRunId) === '' ? {} : { runId: fixtureTextOf(writer.pendingCheckRunId) })
    }
  }
  return {
    kind: 'attempt',
    attemptId: fixtureTextOf(writer?.attemptId),
    sliceId: fixtureTextOf(writer?.sliceId),
    planGeneration: writer?.planGeneration,
    taskId: fixtureTextOf(writer?.taskId),
    ...(fixtureTextOf(writer?.runId) === '' ? {} : { runId: fixtureTextOf(writer.runId) }),
    ...(fixtureTextOf(writer?.executionId) === '' ? {} : { executionId: fixtureTextOf(writer.executionId) })
  }
}

/**
 * One release observation for an old attempt or checking Slice.
 * @param writer - the writer entry from the request
 * @param options - `{ state, canReactivate, allWritableProcessesExited, canStart, processes, raw }`;
 *   `exited` defaults to one exited build process and `not-started` to no process at all
 * @returns one entity with a `release` block
 */
export function fixtureReleaseObservationOf(writer, {
  state = 'exited',
  canReactivate = false,
  allWritableProcessesExited = true,
  canStart = false,
  processes = undefined,
  raw = undefined
} = {}) {
  const tag = fixtureTextOf(writer?.attemptId) || fixtureTextOf(writer?.sliceId) || 'writer'
  const release = {
    state,
    complete: true,
    processes: processes ?? (state === 'not-started'
      ? []
      : [{ id: `proc-${tag}-build`, kind: 'build', status: 'exited' }]),
    raw: raw ?? (state === 'not-started'
      ? 'isolated fixture not-started record'
      : 'isolated fixture process exit record')
  }
  if (state === 'not-started') {
    release.canStart = canStart
    release.canReactivate = canReactivate
  } else {
    release.canReactivate = canReactivate
    release.allWritableProcessesExited = allWritableProcessesExited
  }
  return { ...fixtureEntityBaseOf(writer), release }
}

/** One observation envelope for the temporary or shared writer fixtures. */
export function fixtureObservationOf(request, {
  target = null,
  others = [],
  observedAt = null,
  hostId = 'fixture-host-1',
  fixtureId = 'isolated-fixture-writers',
  source = 'isolated-fixture',
  raw = 'isolated fixture observation record'
} = {}) {
  return {
    requestId: request.requestId,
    source,
    fixtureId,
    observedAt: observedAt ?? fixtureObservedAtOf(request),
    hostId,
    raw,
    target,
    others
  }
}

/**
 * One explicit stop-check observation for the writers a check asked about.
 * @param request - the stop-check request (`purpose: 'stop-check'`, target null)
 * @param options - `{ stateOf }`; `stateOf(writer)` returns `released`, `not-started`, `running`,
 *   `read-only` or `absent`
 * @returns the observation envelope
 */
export function stopCheckObservationOf(request, { stateOf = null } = {}) {
  const writers = Array.isArray(request?.writers) ? request.writers : []
  const stateOfWriter = typeof stateOf === 'function'
    ? stateOf
    : (writer) => (writer?.kind === 'attempt'
      && ['received', 'cancelled', 'replaced'].includes(fixtureTextOf(writer.status))
      ? 'released'
      : 'running')
  const area = Array.isArray(request?.writeArea?.roots)
    ? request.writeArea.roots.filter((item) => typeof item === 'string' && item !== '')
    : []
  const workspaceRoot = area[0] ?? '/tmp/slice-writer-fixture/workspace'
  const others = []
  for (const writer of writers) {
    const state = stateOfWriter(writer, request)
    if (state === 'absent') continue
    if (state === 'released') {
      others.push(fixtureReleaseObservationOf(writer))
      continue
    }
    if (state === 'not-started') {
      others.push(fixtureReleaseObservationOf(writer, { state: 'not-started' }))
      continue
    }
    if (state === 'read-only') {
      const execution = fixtureReadOnlyExecutionOf(workspaceRoot)
      others.push({
        ...fixtureEntityBaseOf(writer),
        executionId: fixtureTextOf(writer.executionId) || fixtureWriterIdOf(
          fixtureTextOf(writer.attemptId) || fixtureTextOf(writer.sliceId) || 'writer'
        ),
        execution
      })
      continue
    }
    const tag = fixtureTextOf(writer.attemptId) || fixtureTextOf(writer.sliceId) || 'writer'
    others.push(fixtureReleaseObservationOf(writer, {
      state: 'exited',
      canReactivate: true,
      allWritableProcessesExited: false,
      processes: [{ id: `proc-${tag}-build`, kind: 'build', status: 'running' }],
      raw: 'isolated fixture background process still running'
    }))
  }
  return fixtureObservationOf(request, { target: null, others })
}

/** The default stop-check answer: finished attempts released, others still running. */
export function defaultStopEvidenceOf(request) {
  return Promise.resolve(stopCheckObservationOf(request))
}

/** The default admission evidence: release finished attempts, isolate open ones, and cover all pairs. */
function defaultAdmissionEvidence() {
  return async (request) => {
    const target = request.target
    const writers = Array.isArray(request.writers) ? request.writers : []
    const area = Array.isArray(request.writeArea?.roots)
      ? request.writeArea.roots.filter((item) => typeof item === 'string' && item !== '')
      : []
    const workspaceRoot = area[0] ?? '/tmp/slice-writer-fixture/workspace'
    const recorded = request.recordedBoundary ?? null
    const stateOf = (writer) => {
      if (writer.kind === 'slice') return 'released'
      if (['received', 'cancelled', 'replaced'].includes(fixtureTextOf(writer.status))) return 'released'
      const recordedKind = fixtureTextOf(writer.recordedBoundaryKind)
      if (recordedKind === 'read-only') return 'read-only'
      if (recordedKind === 'released') return 'writer'
      return 'isolated'
    }
    const activeBlockers = writers.filter((writer) => stateOf(writer) === 'isolated')
    const targetKind = recorded?.kind === 'read-only'
      ? 'read-only'
      : (recorded?.kind === 'isolated' || (recorded === null && writers.length > 0)
        ? 'isolated'
        : 'writer')
    const targetKey = fixtureTargetKeyOf(target)
    const targetRoots = fixtureWriterRootsOf(targetKey)
    const targetPaths = fixtureWriterPathsOf(targetRoots)
    const activePaths = activeBlockers.flatMap((writer) => fixtureWriterPathsOf(
      fixtureWriterRootsOf(fixtureBlockerKeyOf(writer))
    ))
    const targetExecution = targetKind === 'read-only'
      ? fixtureReadOnlyExecutionOf(workspaceRoot)
      : (targetKind === 'writer'
        ? fixtureNormalExecutionOf(workspaceRoot)
        : fixtureIsolatedExecutionOf(targetKey, [...activePaths, ...area]))
    const targetEntity = {
      kind: 'attempt',
      attemptId: target.attemptId,
      requestId: target.requestId,
      sliceId: target.sliceId,
      planGeneration: target.planGeneration,
      taskId: target.taskId,
      baselineDigest: target.baselineDigest,
      policyId: target.policyId,
      session: target.session,
      executionId: fixtureTextOf(target.executionId) || fixtureWriterIdOf(targetKey),
      execution: targetExecution
    }
    const others = writers.map((writer) => {
      const kind = stateOf(writer)
      if (kind === 'released') return fixtureReleaseObservationOf(writer)
      const key = fixtureBlockerKeyOf(writer)
      const executionId = fixtureTextOf(writer.executionId) || fixtureWriterIdOf(key)
      if (kind === 'read-only') {
        return {
          ...fixtureEntityBaseOf(writer),
          executionId,
          execution: fixtureReadOnlyExecutionOf(workspaceRoot)
        }
      }
      if (kind === 'writer') {
        return {
          ...fixtureEntityBaseOf(writer),
          executionId,
          execution: fixtureNormalExecutionOf(workspaceRoot)
        }
      }
      const otherPaths = activeBlockers
        .filter((other) => other !== writer)
        .flatMap((other) => fixtureWriterPathsOf(
          fixtureWriterRootsOf(fixtureBlockerKeyOf(other))
        ))
      const negative = [
        ...(targetKind === 'isolated' ? targetPaths : []),
        ...otherPaths,
        ...area
      ]
      return {
        ...fixtureEntityBaseOf(writer),
        executionId,
        execution: fixtureIsolatedExecutionOf(key, negative)
      }
    })
    return fixtureObservationOf(request, {
      target: target === null || target === undefined ? null : targetEntity,
      others
    })
  }
}

/**
 * Compose one trusted writer evidence seam: every stop-check request is answered by the case's own
 * explicit stop facts, while registration and start keep using the default admission fixture.
 * @param stopEvidence - function answering one stop-check request
 * @returns the `deliveryWriteEvidence` seam
 */
export function writerEvidenceWith(stopEvidence) {
  const admission = defaultAdmissionEvidence()
  return async (request) => (request?.purpose === 'stop-check'
    ? stopEvidence(request)
    : admission(request))
}

/** The default writer evidence: admission for register/start/handover and stop facts for stop-check. */
export function defaultWriterEvidence() {
  const admission = defaultAdmissionEvidence()
  return async (request) => (request?.purpose === 'stop-check'
    ? stopCheckObservationOf(request)
    : admission(request))
}

/**
 * Build one isolated trusted-route adapter for the delivery tests.
 *
 * The adapter is the test double of the trusted composition that classifies model routes and supplies
 * the actual model-call evidence: it never stands for a real host record. `capabilities` are the trusted
 * role/duty/route grants, `selection` answers the trusted final selection of a dispatch when the raw
 * options do not pin it, and `observations` answers the real route observations of one run.
 * @param options - `{ capabilities, allowedRoutes, instances, selection, observations, advertisedModels }`
 * @returns the route adapter handed to a delivery installer
 */
export function routeAdapterOf({
  capabilities = [], allowedRoutes = undefined, instances = undefined,
  selection = null, observations = null, advertisedModels = null
} = {}) {
  return {
    capabilities,
    ...(allowedRoutes !== undefined ? { allowedRoutes } : {}),
    ...(instances !== undefined ? { instances } : {}),
    ...(selection !== null ? { selection } : {}),
    ...(observations !== null ? { observations } : {}),
    ...(advertisedModels !== null ? { advertisedModels } : {})
  }
}

/**
 * One built-in route observation for an execution identity, using the fixture's trusted actual route.
 * @param execution - the execution identity handed to the route seam
 * @param options - `{ provider, model, effort, omitEffort, overrides }`; `omitEffort` leaves the actual
 *   effort out so the missing-tier refusal can be exercised
 * @returns one observation list
 */
export function builtinRouteObservationsOf(execution, {
  provider = 'deepseek', model = 'deepseek-v4.1', effort = 'high', omitEffort = false, overrides = {}
} = {}) {
  return [{
    channel: 'builtin',
    source: 'host',
    runId: execution.runId,
    childId: execution.childId,
    parentSessionId: execution.parentSessionId,
    messageId: execution.messageId,
    provider,
    model,
    ...(omitEffort ? {} : { effort }),
    ...overrides
  }]
}

/**
 * One external route observation for an execution identity, using the fixture's trusted actual route.
 * @param execution - the execution identity handed to the route seam
 * @param options - `{ model, effort, omitEffort, overrides }`
 * @returns one observation list
 */
export function externalRouteObservationsOf(execution, {
  model = 'claude-test', effort = 'max', omitEffort = false, overrides = {}
} = {}) {
  return [{
    channel: 'external',
    source: 'host',
    dispatchId: execution.dispatchId,
    jobId: execution.jobId,
    session: execution.session,
    cli: execution.cli,
    model,
    ...(omitEffort ? {} : { effort }),
    ...overrides
  }]
}
