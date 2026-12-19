import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gitEnv } from '../../lib/slice-module/git.js'
import { readModule, updateModule } from '../../lib/slice-module/store.js'

const execFileAsync = promisify(execFile)

/**
 * Create a temp directory that is removed when the test ends.
 *
 * The path is the real one, not the spelling `mkdtemp` returned: temp directories on some hosts are
 * reached through a link (`/var` -> `/private/var` on macOS), and a fixture that keeps the linked
 * spelling would have to disagree with every real path the product code reads back from git.
 * @param t - node:test context (may be omitted)
 * @param prefix - directory name prefix
 * @returns the temp directory path
 */
export async function tempDir(t, prefix = 'slice-module-') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  t?.after?.(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/**
 * Create a real git repository at `dir` (working tree only, no commit).
 * @param dir - directory to initialize
 * @returns the same directory
 */
export async function initRepo(dir) {
  await mkdir(dir, { recursive: true })
  await execFileAsync('git', ['init', '-q'], { cwd: dir, env: gitEnv(), windowsHide: true })
  return dir
}

/**
 * Write JSON the way the store does: two-space indent and a trailing newline.
 * @param filePath - target file
 * @param value - JSON-serializable value
 */
export async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/**
 * Action context with a fixed clock and a git probe that always reports success.
 * @param options - override the clock value or the git probe
 * @returns the context object handed to module actions
 */
export function actionContext({ now = '2026-01-02T03:04:05.000Z', git = async () => true } = {}) {
  return { now: () => now, git }
}

/**
 * Build `init` parameters for one git workspace.
 * @param moduleDir - absolute module directory
 * @param root - workspace root that is a git top level
 * @param overrides - extra or replacement parameters
 * @returns parameters for the `init` action
 */
export function initParams(moduleDir, root, overrides = {}) {
  return {
    action: 'init',
    moduleDir,
    title: '演示模块',
    goal: '把流程做出来',
    workspaces: [{ name: 'main', vcs: 'git', root, build: [], tests: [] }],
    ...overrides
  }
}

/** Absolute path of the fake p4 command line script. */
export const FAKE_P4_SCRIPT = fileURLToPath(new URL('./fake-p4.js', import.meta.url))

/**
 * A fake P4 command line wired to a state file. The p4 wrapper reads the whole world from
 * `FAKE_P4_STATE`, so the test can inspect and change it between actions.
 * @param dir - directory that holds the state file (usually the temp dir of the test)
 * @param state - initial fake state (`info`, `opened`, `changes`, `nextChange`, ...)
 * @returns `{ statePath, read, write, override }`; `override` is meant for `createSliceModuleTool`
 */
export async function fakeP4State(dir, state) {
  // Every fake server gets its own directory, so one test can run several servers side by side.
  const stateDir = await mkdtemp(join(dir, 'p4-'))
  const statePath = join(stateDir, 'state.json')
  const write = async (value) => writeFile(statePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await write(state)
  return {
    statePath,
    override: { bin: process.execPath, prefixArgs: [FAKE_P4_SCRIPT], env: { FAKE_P4_STATE: statePath } },
    read: async () => JSON.parse(await readFile(statePath, 'utf8')),
    write
  }
}

/**
 * Outline slices used by the tool tests; the second one depends on the first.
 * @returns a fresh slice list
 */
export function outlineSlices() {
  return [
    {
      id: 'S01',
      title: '状态文件',
      delivers: '状态的读写和生成',
      acceptance: ['读写一致'],
      dependsOn: [],
      size: 'large',
      focus: 'plugin-dev'
    },
    {
      id: 'S02',
      title: '流程动作',
      delivers: '从设计到验收的动作',
      acceptance: ['能走完一个 Slice'],
      dependsOn: ['S01'],
      size: 'medium',
      focus: 'plugin-dev'
    }
  ]
}

/**
 * Approved minimum-guidance fixture for the isolated V2 delivery exercises.
 *
 * It only exists for the tests that construct an isolated pilot tool: it supplies the structured
 * fields the task and design records cannot carry (complex/critical guidance and the retry
 * principle), so the recorded deliverable, acceptance and write area stay the real task facts. It is
 * never a production default and it can only add missing fields; a test that needs a missing or
 * stopped assessment removes fields per stage through `byStage` and supplies verified stop facts
 * through `facts`.
 * @param options - `{ guidance, facts, byStage }`; `byStage[stage]` is `{ guidance?, facts?, omit? }`,
 *   `omit` removes named approved fields for that stage
 * @returns a trusted `deliveryGuidance` constructor seam for `createSliceModuleTool`
 */
export function deliveryGuidanceFixture({ guidance = {}, facts = {}, byStage = {} } = {}) {
  const approved = {
    interfaces: '沿用现有模块边界和调用方签名，只改任务范围内的行为，不改对外契约',
    algorithm: '在现有实现结构上做最小修改，不引入新依赖、新调度或新的共享状态',
    edgeInputs: '空输入、重复调用、边界值和已有工作区改动都要保持既有行为',
    failureBranches: '失败时如实返回错误并写进交付说明，不吞掉失败或伪造通过',
    order: '先核对批准范围与基线，再改实现，最后用批准命令验证',
    ownership: '写区由本片写者独占；范围外文件不动，改动留给用户提交',
    invariants: '已确认决定、冻结边界和既有行为保持不变',
    counterexamples: '只让测试变绿、只改验证依据或只恢复输出都不算完成',
    measurement: '在同一快照上用已批准命令验证，并如实记录命令与结果',
    principle: '先确认根因对应的最小边界，再在直接路径上修复，不扩散到无关调用方'
  }
  const removeKeys = (target, keys) => {
    for (const key of Array.isArray(keys) ? keys : []) delete target[key]
    return target
  }
  return (context = {}) => {
    const stage = typeof context?.stage === 'string' ? context.stage : ''
    const override = stage !== '' && byStage !== null && typeof byStage === 'object' && Object.hasOwn(byStage, stage)
      ? byStage[stage]
      : {}
    const stageGuidance = override !== null && typeof override === 'object' && override.guidance !== undefined
      ? override.guidance
      : {}
    const stageFacts = override !== null && typeof override === 'object' && override.facts !== undefined
      ? override.facts
      : {}
    const value = { ...approved }
    removeKeys(value, override?.omit)
    Object.assign(value, guidance)
    Object.assign(value, stageGuidance)
    return {
      guidance: value,
      facts: { ...(facts ?? {}), ...(stageFacts ?? {}) }
    }
  }
}

/**
 * In-memory stand-in for the `agentTeams` service. Tasks start unowned; `claim` moves a task to
 * in_progress, which is what the real board requires before `complete`. The service can be switched
 * on by the plugin itself (`setEnabled`), and a test can make that switch fail.
 * @param options - `{ enabled }` initial team-mode switch
 * @returns `{ teams, tasks, setEnabled, failEnable, enableCalls }`; `tasks` is a Map of task id to
 *   task value, `setEnabled` is a test control, `failEnable` makes the next plugin switch throw and
 *   `enableCalls` counts how often the plugin tried
 */
export function fakeAgentTeams({ enabled = true } = {}) {
  const state = { enabled, enableError: null, enableCalls: 0 }
  const tasks = new Map()
  let nextId = 1
  const view = (task) => ({ ...task, blockedBy: [...task.blockedBy], writeScopes: [...task.writeScopes] })
  const teams = {
    isEnabled() {
      return state.enabled
    },
    async setEnabled(caller, value) {
      state.enableCalls += 1
      if (state.enableError !== null) throw new Error(state.enableError)
      state.enabled = value === true
    },
    async createTask(caller, request = {}) {
      if (!state.enabled) throw new Error('enable Agent Teams for this Session before using the task board')
      for (const blocker of request.blockedBy ?? []) {
        if (!tasks.has(blocker)) throw new Error(`blocker task "${blocker}" not found`)
      }
      const task = {
        id: `task-${nextId}`,
        revision: 1,
        subject: String(request.subject ?? ''),
        description: String(request.description ?? ''),
        status: 'pending',
        blockedBy: [...(request.blockedBy ?? [])],
        writeScopes: [...(request.writeScopes ?? [])]
      }
      nextId += 1
      tasks.set(task.id, task)
      return view(task)
    },
    getTask(caller, id) {
      const task = tasks.get(id)
      if (task === undefined) throw new Error(`team task "${id}" not found`)
      return view(task)
    },
    async updateTask(caller, request = {}) {
      const task = tasks.get(request.taskId)
      if (task === undefined) throw new Error(`team task "${request.taskId}" not found`)
      if (task.revision !== request.expectedRevision) {
        throw new Error(`stale team task "${task.id}" revision ${request.expectedRevision}`)
      }
      if (request.action === 'claim') {
        if (task.status !== 'pending') throw new Error(`team task "${task.id}" is not ready to claim`)
        task.status = 'in_progress'
      } else if (request.action === 'complete') {
        if (task.status !== 'in_progress') throw new Error('only an in-progress task can complete')
        task.status = 'completed'
      } else if (request.action === 'reopen') {
        if (task.status !== 'completed') throw new Error('only a completed task can reopen')
        task.status = 'pending'
      } else {
        throw new Error(`unsupported task action ${request.action}`)
      }
      task.revision += 1
      return view(task)
    },
    listTasks() {
      return [...tasks.values()].map(view)
    }
  }
  return {
    teams,
    tasks,
    setEnabled(value) {
      state.enabled = value === true
    },
    failEnable(message) {
      state.enableError = String(message ?? '团队模式打不开')
    },
    enableCalls() {
      return state.enableCalls
    }
  }
}

/**
 * One task board shared by several real processes, kept in a JSON file. The in-memory stand-in above
 * cannot show what a second process did, so a cross-process test would only ever see an empty board
 * and would not notice a task that was never created or never completed.
 *
 * Every call takes a short exclusive lock on the state file, reads it, changes it and writes it back,
 * so two processes calling at the same time cannot lose each other's tasks. All calls are synchronous:
 * a board call is short, and a test process only ever runs one of them at a time.
 * @param statePath - file the board state lives in; created on first use
 * @param options - `{ enabled }` initial team-mode switch
 * @returns `{ teams, read }`; `read` returns the whole board state, including the call log
 */
export function fileAgentTeams(statePath, { enabled = true } = {}) {
  const lockPath = `${statePath}.lock`
  const empty = () => ({ enabled, nextId: 1, tasks: {}, calls: [] })

  const withState = (change) => {
    const deadline = Date.now() + 20_000
    let handle = null
    for (;;) {
      try {
        handle = openSync(lockPath, 'wx')
        break
      } catch (error) {
        // EEXIST is the normal "somebody else has it" answer. On Windows a lock file that another process
        // is just removing can also come back as EPERM/EACCES/EBUSY; all of those mean "try again", not
        // "the board is broken".
        if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error
        if (Date.now() > deadline) throw new Error(`等不到任务板的锁：${lockPath}`)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
      }
    }
    try {
      let state
      try {
        state = JSON.parse(readFileSync(statePath, 'utf8'))
      } catch {
        state = empty()
      }
      state.tasks ??= {}
      state.calls ??= []
      const result = change(state)
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}
`)
      return result
    } finally {
      closeSync(handle)
      unlinkSync(lockPath)
    }
  }

  const view = (task) => ({ ...task, blockedBy: [...task.blockedBy], writeScopes: [...task.writeScopes] })
  const record = (state, call) => {
    state.calls.push({ ...call, at: new Date().toISOString(), pid: process.pid })
  }
  const teams = {
    isEnabled() {
      return withState((state) => { record(state, { action: 'isEnabled' }); return state.enabled })
    },
    async setEnabled(caller, value) {
      withState((state) => { record(state, { action: 'setEnabled', value }); state.enabled = value === true })
    },
    async createTask(caller, request = {}) {
      return withState((state) => {
        if (!state.enabled) throw new Error('enable Agent Teams for this Session before using the task board')
        for (const blocker of request.blockedBy ?? []) {
          if (state.tasks[blocker] === undefined) throw new Error(`blocker task "${blocker}" not found`)
        }
        const task = {
          id: `task-${state.nextId}`,
          revision: 1,
          subject: String(request.subject ?? ''),
          description: String(request.description ?? ''),
          status: 'pending',
          blockedBy: [...(request.blockedBy ?? [])],
          writeScopes: [...(request.writeScopes ?? [])]
        }
        state.nextId += 1
        state.tasks[task.id] = task
        record(state, { action: 'create', taskId: task.id, subject: task.subject })
        return view(task)
      })
    },
    getTask(caller, id) {
      return withState((state) => {
        record(state, { action: 'get', taskId: id })
        const task = state.tasks[id]
        if (task === undefined) throw new Error(`team task "${id}" not found`)
        return view(task)
      })
    },
    async updateTask(caller, request = {}) {
      return withState((state) => {
        const task = state.tasks[request.taskId]
        if (task === undefined) throw new Error(`team task "${request.taskId}" not found`)
        if (task.revision !== request.expectedRevision) {
          throw new Error(`stale team task "${task.id}" revision ${request.expectedRevision}`)
        }
        if (request.action === 'claim') {
          if (task.status !== 'pending') throw new Error(`team task "${task.id}" is not ready to claim`)
          task.status = 'in_progress'
        } else if (request.action === 'complete') {
          if (task.status !== 'in_progress') throw new Error('only an in-progress task can complete')
          task.status = 'completed'
        } else if (request.action === 'reopen') {
          if (task.status !== 'completed') throw new Error('only a completed task can reopen')
          task.status = 'pending'
        } else {
          throw new Error(`unsupported task action ${request.action}`)
        }
        task.revision += 1
        record(state, { action: request.action, taskId: task.id })
        return view(task)
      })
    },
    listTasks() {
      return withState((state) => {
        record(state, { action: 'list' })
        return Object.values(state.tasks).map(view)
      })
    }
  }
  return {
    teams,
    read() {
      return JSON.parse(readFileSync(statePath, 'utf8'))
    }
  }
}

/**
 * Stand-in host tool table. The definitions mirror the shapes `probeModelOverrides` understands.
 * @param options - `{ exposed, subagent, sendMessage }`; set a flag false to hide that shape
 * @returns an object with a `get(name, agent)` method
 */
export function fakeTools({ exposed = true, subagent = true, sendMessage = true } = {}) {
  const definitions = new Map()
  if (subagent) {
    const properties = {
      prompt: { type: 'string' },
      name: { type: 'string' },
      description: { type: 'string' },
      cwd: { type: 'string' }
    }
    if (exposed) {
      properties.provider = { type: 'string' }
      properties.model = { type: 'string' }
      properties.reasoning_effort = { type: 'string' }
    }
    definitions.set('subagent', { parameters: { type: 'object', properties, additionalProperties: false } })
  }
  if (sendMessage) {
    definitions.set('send_message', {
      parameters: { type: 'object', properties: { agent: { type: 'string' }, message: { type: 'string' } } }
    })
  }
  return {
    get(name) {
      return definitions.get(name)
    }
  }
}

/**
 * In-memory stand-in for the host `schedule` service, shaped like the real one: `create` returns one
 * catalog entry with an id, `edit` with `action: 'delete'` removes it and answers
 * `{ id, deleted: true }`, and a delete of an id that is gone answers `{ id, code: 'schedule_not_found' }`
 * instead of throwing. The second argument of both calls is the acting Session, which the plugin passes
 * so the host does not push a change notice into that Session's own conversation.
 *
 * The failure switches are part of the stand-in on purpose: a reminder may never turn a dispatch into a
 * failed action, so the tests have to be able to make the host refuse, answer without an id, or change
 * the module document while the reminder is being created.
 * @param options - `{ createError, editError, emptyId, onCreate }`; `onCreate(request, fake)` runs during
 *   `create`, before the reminder is returned, which is how a test injects a concurrent module write
 * @returns `{ schedule, createCalls, editCalls, activeIds, entries, failCreate, failEdit, returnEmptyId,
 *   failEditCalls }`
 */
export function fakeSchedule({ createError = null, editError = null, emptyId = false, onCreate = null } = {}) {
  const state = { seq: 0, tasks: new Map(), createCalls: [], editCalls: [], createError, editError, emptyId, onCreate }
  const entryOf = (task) => ({ ...task })
  const schedule = {
    async create(request, actorSessionId) {
      state.createCalls.push({ request, actorSessionId })
      if (typeof state.onCreate === 'function') await state.onCreate(request, api)
      if (state.createError !== null) throw new Error(state.createError)
      if (state.emptyId === true) return { id: '', title: request?.title ?? '' }
      state.seq += 1
      const id = `schedule-${state.seq}`
      const at = new Date().toISOString()
      state.tasks.set(id, {
        id,
        title: String(request?.title ?? ''),
        prompt: String(request?.prompt ?? ''),
        timing: request?.timing,
        target: request?.target,
        involvedSessionIds: [actorSessionId].filter((value) => typeof value === 'string' && value !== ''),
        status: 'active',
        createdAt: at,
        updatedAt: at
      })
      return entryOf(state.tasks.get(id))
    },
    async edit(request, actorSessionId) {
      state.editCalls.push({ request, actorSessionId })
      if (state.editError !== null) throw new Error(state.editError)
      if (request?.action !== 'delete') throw new Error(`fake schedule 不支持 ${String(request?.action)}`)
      if (!state.tasks.has(request.id)) return { id: request.id, code: 'schedule_not_found' }
      state.tasks.delete(request.id)
      return { id: request.id, deleted: true }
    }
  }
  const api = {
    schedule,
    createCalls: () => state.createCalls,
    editCalls: () => state.editCalls,
    activeIds: () => [...state.tasks.keys()],
    entries: () => [...state.tasks.values()].map(entryOf),
    failCreate(message) { state.createError = String(message) },
    failEdit(message) { state.editError = String(message) },
    returnEmptyId(value = true) { state.emptyId = value === true },
    setOnCreate(fn) { state.onCreate = fn },
    failEditCalls: () => state.editCalls.filter((call) => call?.request?.action === 'delete')
  }
  return api
}

/**
 * Run one git command and return its output. `check-ignore` is the one command that rejects literal
 * pathspecs, so the switch that the other children get is off here, the same way the snapshot code
 * runs that command.
 * @param dir - working tree to run in
 * @param args - git arguments
 * @returns the command output
 */
export async function gitOutput(dir, args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd: dir, env: gitEnv({ GIT_LITERAL_PATHSPECS: '0' }), encoding: 'utf8', windowsHide: true
  })
  return stdout
}

/**
 * Write one file below a directory, creating parent directories first.
 * @param root - directory root
 * @param relativePath - path inside `root`
 * @param content - file content
 */
export async function writeFileIn(root, relativePath, content) {
  const target = join(root, relativePath)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content, 'utf8')
}

/**
 * Stage everything and create one commit with a fixed identity.
 * @param dir - repository working tree
 * @param message - commit message
 */
export async function commitAll(dir, message) {
  await execFileAsync('git', ['add', '-A'], { cwd: dir, env: gitEnv(), windowsHide: true })
  await execFileAsync('git', [
    '-c', 'user.name=slice-module-test', '-c', 'user.email=test@localhost', 'commit', '-q', '-m', message
  ], { cwd: dir, env: gitEnv(), windowsHide: true })
}

/**
 * Write one Tasker delivery file with sensible defaults.
 * @param filePath - target file
 * @param overrides - replacement fields
 * @returns the object that was written
 */
export async function writeDelivery(filePath, overrides = {}) {
  const value = {
    filesTouched: [],
    report: { done: '按设计稿改好了', issues: '没有', next: '没有特别要注意的' },
    scopeRequests: [],
    contractQuestions: [],
    selfCheck: '跑了配置里的命令',
    ...overrides
  }
  await mkdir(dirname(filePath), { recursive: true })
  await writeJson(filePath, value)
  return value
}

/**
 * One finding of a fake review result; fields that every finding needs get defaults.
 * @param overrides - replacement fields
 * @returns a finding object
 */
export function reviewFinding(overrides = {}) {
  return {
    severity: 'yellow',
    category: 'bug',
    file: 'src/shared.js',
    line: 1,
    issue: '有一个问题',
    impact: '会有影响',
    fix: '这样改',
    evidence: 'export const value = 2',
    triggerPath: '打开页面就会走到这里',
    checkItem: null,
    ...overrides
  }
}

/**
 * A fake review result. The checklist is filled with "safe" answers of the requested size.
 * @param options - `{ checklistSize, findings, previous, unverifiable }`
 * @returns the review object a Reviewer would write
 */
export function reviewResult({ checklistSize = 0, findings = [], previous, unverifiable = [] } = {}) {
  const checklist = Array.from({ length: checklistSize }, (_, index) => ({
    item: `第 ${index + 1} 个问题`, answer: 'safe', note: ''
  }))
  const value = { checklist, findings, unverifiable }
  if (previous !== undefined) value.previous = previous
  return value
}

/**
 * Write one fake review result file.
 * @param filePath - target file
 * @param value - review object
 * @returns the object that was written
 */
export async function writeReview(filePath, value) {
  await mkdir(dirname(filePath), { recursive: true })
  await writeJson(filePath, value)
  return value
}

/**
 * Build the stored shape of a Slice that really started before the review-convergence protocol: the
 * design and implementation dispatches, the reviews and the check stay, the new-protocol markers are
 * absent. Only the fixture is old; the runtime keeps both branches, so `review-verify` still takes the
 * Lead's verdicts for it.
 *
 * Call it once per Slice, right after the Slice really started its work: the old protocol never writes
 * the markers back, so a second call would only rewrite the same bytes under another revision.
 * @param world - the test world whose module document is written
 * @param sliceId - Slice id
 * @returns the module document the update published
 */
export async function makeLegacySlice(world, sliceId) {
  const before = await readModule(world.moduleDir)
  const { module } = await updateModule(world.moduleDir, before.revision, (draft) => {
    const target = (Array.isArray(draft.slices) ? draft.slices : []).find((item) => item?.id === sliceId)
    if (target === undefined) throw new Error(`makeLegacySlice: 模块里没有 Slice ${sliceId}`)
    if (target.reviewFlow !== 2) {
      throw new Error(`makeLegacySlice: ${sliceId} 已经不是刚真实开工的新片，旧片只能构造一次`)
    }
    delete target.reviewFlow
    delete target.activeExecutor
    return null
  })
  return module
}

/**
 * Run a test fixture once with its setup-only argument before the test really uses it. macOS pays a
 * large first-run cost for a freshly written executable; without this the first real query can look
 * like a timeout, or reach the test before a sleeping stub has written its pid. A fixture that cannot
 * start, exits non-zero or answers anything fails here instead of being swallowed.
 * @param script - absolute path of the fixture executable
 * @param args - arguments that make the fixture exit 0 before doing its real work
 */
export async function runFixtureSetup(script, args = ['--setup-only']) {
  const { stdout, stderr } = await execFileAsync(script, args, { windowsHide: true })
  if (stdout !== '' || stderr !== '') {
    throw new Error(`测试替身就绪探针不应有输出：${JSON.stringify({ stdout, stderr })}`)
  }
}

/**
 * Put a fake `codegraph` executable first on PATH for the duration of the test. The fake answers
 * `callers -j <symbol>` from a table, so a test can produce a result, a missing symbol or a missing
 * index without installing anything.
 * @param t - node:test context (its `after` restores PATH)
 * @param responses - map from symbol to `{ stdout, stderr, code }`; the key `*` is the fallback
 * @returns the directory holding the fake executable
 */
export async function withFakeCodegraph(t, responses = {}) {
  const dir = await tempDir(t, 'fake-codegraph-')
  const script = join(dir, 'fake-codegraph.mjs')
  await writeFile(script, [
    'const args = process.argv.slice(2)',
    'const symbol = args[args.length - 1]',
    "const table = JSON.parse(process.env.FAKE_CODEGRAPH_RESPONSE ?? '{}')",
    "const entry = table[symbol] ?? table['*'] ?? { stdout: '', stderr: '', code: 1 }",
    "if (entry.stdout) process.stdout.write(String(entry.stdout))",
    "if (entry.stderr) process.stderr.write(String(entry.stderr))",
    'process.exit(Number.isInteger(entry.code) ? entry.code : 0)'
  ].join('\n'), 'utf8')
  if (process.platform === 'win32') {
    await writeFile(join(dir, 'codegraph.cmd'), `@echo off\r\nnode "${script}" %*\r\n`, 'utf8')
  } else {
    // The setup probe only runs this wrapper (the first-run cost macOS pays for a new executable);
    // the real query is still a fresh child process with the product's own 4s timeout.
    const wrapper = join(dir, 'codegraph')
    await writeFile(wrapper, [
      '#!/bin/sh',
      '# Setup probe: exit 0 without answering anything (see runFixtureSetup).',
      '[ "$1" = "--setup-only" ] && exit 0',
      `exec node "${script}" "$@"`,
      ''
    ].join('\n'), 'utf8')
    await chmod(wrapper, 0o755)
    await runFixtureSetup(wrapper)
  }
  const previous = process.env.PATH ?? ''
  process.env.PATH = `${dir}${delimiter}${previous}`
  process.env.FAKE_CODEGRAPH_RESPONSE = JSON.stringify(responses)
  t?.after?.(() => {
    process.env.PATH = previous
    delete process.env.FAKE_CODEGRAPH_RESPONSE
  })
  return dir
}
