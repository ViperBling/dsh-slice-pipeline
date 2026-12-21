/**
 * Two-root coordination for one project scope.
 *
 * The technical root is an ordinary session that was explicitly upgraded: it keeps its own session id
 * and history and only changes its session-local model selection. The execution root is a second,
 * independent root that is created once, under an identity reserved from the start confirmation, and
 * only while that confirmation is still valid for the same design version, scope and authorization
 * version. Cross-root messages are composed from host-verified records of the bound root, booked once
 * against a durable key, and never re-sent when their outcome is unknown.
 *
 * Every decision here is a refusal unless the host facts prove it: this module never infers authority
 * from module files, model text, task boards, a relayed message or a caller-supplied "approved" flag.
 *
 * Interface notes.
 * - Failure receipts: every method answers `{ ok: false, reason, needsUser?, unknown?, key? }` and
 *   never throws. `needsUser` means only the user may decide; `unknown` means the host outcome was
 *   never learned, so the scene is kept and nothing is re-sent. Ports answer `{ ok: false, problem }`
 *   and never throw either; a port that cannot answer is treated as unknown, never as absence.
 * - Reach: `upgrade` changes only the caller's own session model; `confirm` writes one confirmation
 *   fact; `openExecution` may create or resume exactly one reserved root and switch that root's own
 *   team; `relay` may deliver one host message per booked key and withdraw pending ones; `reconcile`
 *   writes nothing; `dispose` only releases the subscription. No method writes a module record, a
 *   task board, a deployment default or any authorization.
 */

import { createHash, randomUUID } from 'node:crypto'

/** The record shape this coordinator writes and reads. */
export const DUAL_LEAD_SCHEMA = 1

/**
 * How one relayed action may travel: which root may originate it, which root receives it, whether
 * delivering it may wake that root's model, and which host record kinds may stand behind it.
 */
const ROUTING = Object.freeze({
  decision: { from: 'technical', to: 'execution', wake: true, kinds: ['user'] },
  'technical-answer': { from: 'technical', to: 'execution', wake: true, kinds: ['user', 'assistant', 'tool'] },
  'technical-question': { from: 'execution', to: 'technical', wake: true, kinds: ['user', 'assistant', 'tool'] },
  'task-book': { from: 'execution', to: 'technical', wake: false, kinds: ['user', 'tool'] }
})

/** Actions that change the user's boundary: they stop for the user instead of crossing a root. */
const NEEDS_USER_ACTIONS = new Set(['contract-change', 'scope-change', 'budget-overrun', 'major-risk'])

/** Actions the execution root decides by itself and records in its own module record. */
const SELF_ACTIONS = new Set(['routine'])

/** Actions that never cross a root at all. */
const NEVER_ACTIONS = new Set(['progress'])

/** The order one relay record may advance in; a lower state never overwrites a higher one. */
const STATE_RANK = Object.freeze({
  refused: 0,
  requested: 1,
  delivered: 2,
  enqueued: 3,
  claimed: 4,
  committed: 5,
  void: 6,
  unknown: 7
})

/** States in which a record still waits in the target's inbox. */
const PENDING_STATES = new Set(['requested', 'delivered', 'enqueued'])

/** States that already prove the host accepted the message. */
const ACCEPTED_STATES = new Set(['delivered', 'enqueued', 'claimed', 'committed'])

/** States whose real outcome this process never learned. */
const UNKNOWN_STATES = new Set(['requested', 'unknown'])

/** How many booked keys and delivered message ids one process keeps addressable. */
const INDEX_LIMIT = 256

/** How long, in milliseconds and cumulatively, one claim waits for the durable commit it precedes. */
const CLAIM_RECHECK_MS = Object.freeze([0, 60, 140, 300])

/** The marker line the coordinator puts on a relayed message so an inbox event can be attributed. */
const RELAY_MARKER = /^\[relay:([A-Za-z0-9._-]{1,64})\]\n?/

/** The trimmed text of a value, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Whether a value is a plain object. */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A stable digest of one JSON-shaped value. */
function digestOf(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** A short reason for a thrown value. */
function reasonOf(error) {
  const message = typeof error?.message === 'string' ? error.message.trim() : String(error ?? '').trim()
  return message === '' ? '未知错误' : message
}

/** The text of one message, whether it arrives as text or as content blocks. */
function textOfMessage(message) {
  if (typeof message === 'string') return message
  if (!isPlainObject(message)) return ''
  if (typeof message.text === 'string') return message.text
  if (!Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** The relay key one host message carries, or an empty string. */
function relayKeyOfMessage(message) {
  const match = RELAY_MARKER.exec(textOfMessage(message))
  return match === null ? '' : match[1]
}

/** The relayed body one host message carries: its text without the marker line. */
function bodyOfMessage(message) {
  return textOfMessage(message).replace(RELAY_MARKER, '')
}

/** Whether one message source is the host's own relay source. */
function isRelaySource(source) {
  return isPlainObject(source) && source.kind === 'agent-message' && source.form === 'relay'
}

/** The normalized scope of a value, or null when it does not name a module and a generation. */
function scopeOf(value) {
  if (!isPlainObject(value)) return null
  const moduleRef = textOf(value.moduleRef)
  if (moduleRef === '') return null
  const planGeneration = value.planGeneration
  if (!Number.isInteger(planGeneration) || planGeneration < 1) return null
  return { moduleRef, planGeneration }
}

/** Whether two normalized scopes are the same module and generation. */
function sameScope(left, right) {
  return left.moduleRef === right.moduleRef && left.planGeneration === right.planGeneration
}

/** The normalized real scope of a confirmation: the canonical paths it was approved for. */
function pathsOf(value) {
  if (!Array.isArray(value)) return []
  const paths = []
  for (const item of value) {
    const text = textOf(item)
    if (text !== '' && !paths.includes(text)) paths.push(text)
  }
  return [...paths].sort()
}

/** The caller session a fact names, in either of the two shapes a host composition uses. */
function callerOf(facts) {
  const direct = textOf(facts?.callerId)
  if (direct !== '') return direct
  return textOf(facts?.caller?.agentId)
}

/** The binding one call asserts, with only the fields it actually named. */
function bindingOf(facts) {
  const binding = {}
  const sliceId = textOf(facts?.sliceId)
  if (sliceId !== '') binding.sliceId = sliceId
  const designVersion = textOf(facts?.design?.version)
  if (designVersion !== '') binding.designVersion = designVersion
  const paths = pathsOf(facts?.paths)
  if (paths.length > 0) binding.paths = paths
  return binding
}

/** The key that identifies one confirmation and everything relayed under it. */
function confirmationKeyOf(scope, operationId, binding) {
  return digestOf([
    scope.moduleRef,
    scope.planGeneration,
    operationId,
    binding.sliceId ?? '',
    binding.designVersion ?? '',
    binding.paths ?? []
  ]).slice(0, 32)
}

/** The reserved identity of the execution root of one confirmation. */
function reservedRootIdOf(scope, operationId) {
  return `pair-${digestOf([scope.moduleRef, scope.planGeneration, operationId]).slice(0, 24)}`
}

/** The rank of one relay state. */
function rankOf(state) {
  const rank = STATE_RANK[state]
  return rank === undefined ? 0 : rank
}

/** The latest fact of one kind, or null. */
function latestOf(entries, kind) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].kind === kind) return entries[index]
  }
  return null
}

/** Every fact of one kind. */
function allOf(entries, kind) {
  return entries.filter((entry) => entry.kind === kind)
}

/** One relay record per key: the fields of its facts merged, with a state that never goes backwards. */
function relayRecordsOf(entries) {
  const records = new Map()
  for (const entry of allOf(entries, 'relay')) {
    const key = textOf(entry.key)
    if (key === '') continue
    const current = records.get(key)
    if (current === undefined) {
      records.set(key, { ...entry })
      continue
    }
    const next = { ...current, ...entry }
    if (rankOf(entry.state) < rankOf(current.state)) next.state = current.state
    records.set(key, next)
  }
  return records
}

/**
 * The technical root this scope recorded, or an empty string when it cannot be told.
 *
 * The durable ledger is the authority, not the order a port happens to return its held grants in.
 * Every `root-upgraded` record of one scope must name the same root; conflicting records are reported
 * as no known root so every dependent decision stays closed instead of picking whichever came last.
 * @param entries - the durable ledger entries of one scope
 * @returns the unique technical root id, or ''
 */
function technicalRootOf(entries) {
  const roots = [...new Set(allOf(entries, 'root-upgraded')
    .map((entry) => textOf(entry?.technicalRootId))
    .filter((id) => id !== ''))]
  return roots.length === 1 ? roots[0] : ''
}

/** The execution root this scope really created, or an empty string. */
function executionRootOf(entries) {
  const created = latestOf(entries, 'root-created')
  return created === null ? '' : textOf(created.reservedRootId)
}

/** The reason two bindings disagree on a field the caller asserted, or an empty string. */
function bindingProblemOf(recorded, asserted) {
  for (const [field, value] of Object.entries(asserted)) {
    const own = recorded === null || recorded === undefined ? undefined : recorded[field]
    const same = Array.isArray(value) ? JSON.stringify(value) === JSON.stringify(own ?? []) : value === own
    if (!same) return `${field} 和已确认的不一样`
  }
  return ''
}

/** The reason a confirmation contradicts what the upgrade was approved for, or an empty string. */
function upgradeDriftOf(upgradeBinding, confirmed) {
  for (const [field, value] of Object.entries(upgradeBinding ?? {})) {
    const own = confirmed === null || confirmed === undefined ? undefined : confirmed[field]
    const same = Array.isArray(value) ? JSON.stringify(value) === JSON.stringify(own ?? []) : value === own
    if (!same) return `${field} 和升级时批准的不一样`
  }
  return ''
}

/**
 * The real-host session adapter: the session facts the coordinator needs, read from the running DSH
 * services only. It never touches a deployment default, never messages through the subagent tree, and
 * answers with `{ ok: false, problem }` whenever a service or a fact is missing.
 * @param ctx - the Cordis context of the running installation
 * @param options - `{ createUserMessage }`, an optional host message factory
 * @returns the session port the coordinator consumes
 */
export function createDshSessionsAdapter(ctx, options = {}) {
  const factory = typeof options.createUserMessage === 'function' ? options.createUserMessage : null

  /** One registered service, or null when this installation does not have it. */
  const service = (name) => {
    try {
      if (typeof ctx?.get === 'function') {
        const value = ctx.get(name)
        if (value !== undefined && value !== null) return value
      }
      const direct = ctx?.[name]
      return direct === undefined ? null : direct
    } catch {
      return null
    }
  }

  /** The live agent of one session id, or null. */
  const agentOf = (id) => {
    const agents = service('agents')
    if (agents === null || typeof agents.get !== 'function') return null
    try {
      const agent = agents.get(id)
      return agent === undefined || agent === null ? null : agent
    } catch {
      return null
    }
  }

  /** A refusal that says exactly which fact is missing. */
  const problem = (text) => ({ ok: false, problem: text })

  /** A deep-frozen copy, the way the host message factory builds one. */
  const frozen = (value) => {
    if (Array.isArray(value)) return Object.freeze(value.map((item) => frozen(item)))
    if (!isPlainObject(value)) return value
    const copy = {}
    for (const [key, item] of Object.entries(value)) copy[key] = frozen(item)
    return Object.freeze(copy)
  }

  /** One identified user message with the host's own relay source, carrying the text verbatim. */
  const userMessageOf = ({ senderSessionId, text }) => {
    const content = [{ type: 'text', text }]
    const source = { kind: 'agent-message', form: 'relay', senderSessionId }
    if (factory !== null) {
      const built = factory({ content, source })
      if (isPlainObject(built) && textOf(built.id) !== '') return built
    }
    return frozen({ id: randomUUID(), role: 'user', content, source })
  }

  /** The committed events of one session, from the live session or from the durable read. */
  const eventsOf = async (id) => {
    const agent = agentOf(id)
    if (agent !== null && isPlainObject(agent.session) && typeof agent.session.readEvents === 'function') {
      const events = await agent.session.readEvents()
      return { ok: true, events: Array.isArray(events) ? events : [] }
    }
    const query = service('sessionQuery')
    if (query === null || typeof query.readSession !== 'function') {
      return { ok: false, problem: '宿主没有可读的会话日志' }
    }
    const snapshot = await query.readSession(id)
    const events = isPlainObject(snapshot) && Array.isArray(snapshot.events) ? snapshot.events : null
    if (events === null) return { ok: false, problem: '宿主会话日志没有返回事件列表' }
    return { ok: true, events }
  }

  /** One committed record of a session log, normalized to `{ id, kind, source, text }`. */
  const recordOfEvent = (event) => {
    if (!isPlainObject(event)) return null
    const data = isPlainObject(event.data) ? event.data : null
    if (data === null) return null
    if (event.type === 'user/message' || event.type === 'assistant/message') {
      // The host commits a user message with the message itself on `data`; an assistant message
      // carries it under `data.message`. A pending-list splice is not a committed record, so it is
      // never read here: only the durable conversation event proves a record exists.
      const onData = textOf(data.id) !== '' && Array.isArray(data.content) ? data : null
      const message = onData ?? (isPlainObject(data.message) ? data.message : null)
      if (message === null || textOf(message.id) === '') return null
      return {
        id: textOf(message.id),
        kind: event.type === 'user/message' ? 'user' : 'assistant',
        source: isPlainObject(message.source) ? message.source : null,
        text: textOfMessage(message)
      }
    }
    if (event.type === 'tool/call') {
      const callId = textOf(data.callId)
      if (callId === '') return null
      return {
        id: callId,
        kind: 'tool',
        source: { kind: 'tool', callId },
        text: `${textOf(data.name)} ${textOf(data.arguments)}`.trim()
      }
    }
    return null
  }

  return {
    async live(id) {
      const agent = agentOf(id)
      if (agent === null) return problem('这个会话现在不在线')
      return { ok: true, id: textOf(agent.id) === '' ? id : textOf(agent.id) }
    },

    async selectModel(id, selection) {
      const agent = agentOf(id)
      if (agent === null) return problem('这个会话现在不在线')
      if (!isPlainObject(agent.model) || typeof agent.model.select !== 'function') {
        return problem('宿主没有会话本地的选模入口')
      }
      const provider = textOf(selection?.provider)
      const model = textOf(selection?.model)
      if (provider === '' || model === '') return problem('选模必须给出完整的供应商和模型')
      const effort = textOf(selection?.reasoningEffort)
      // Session-local only: the deployment default is never written from here.
      agent.model.select(effort === '' ? { provider, model } : { provider, model, reasoningEffort: effort })
      const current = typeof agent.model.current === 'function' ? agent.model.current() : null
      return { ok: true, selection: current === null || current === undefined ? { provider, model } : current }
    },

    async modelOf(id) {
      const agent = agentOf(id)
      if (agent === null) return problem('这个会话现在不在线')
      if (!isPlainObject(agent.model) || typeof agent.model.current !== 'function') {
        return problem('宿主没有会话本地的选模读入口')
      }
      const current = agent.model.current()
      return { ok: true, selection: current === undefined ? null : current }
    },

    async createRoot({ id, cwd }) {
      const agents = service('agents')
      if (agents === null || typeof agents.create !== 'function') return problem('宿主没有会话创建服务')
      const reserved = textOf(id)
      if (reserved === '') return problem('创建执行根必须给出预留的会话身份')
      if (agentOf(reserved) !== null) return { ok: false, created: false, problem: '这个会话身份已经存在' }
      const directory = textOf(cwd)
      const createOptions = directory === ''
        ? { sessionId: reserved }
        : { sessionId: reserved, meta: { cwd: directory } }
      try {
        const handle = await agents.create(createOptions)
        const agent = isPlainObject(handle) ? handle.agent : null
        if (isPlainObject(agent) && textOf(agent.id) === reserved) return { ok: true, id: reserved }
      } catch (error) {
        // A rejected creation is rollback-covered: the identity is only certainly free when the
        // registry really does not hold it afterwards.
        if (agentOf(reserved) === null) {
          return { ok: false, created: false, problem: `宿主没有创建出这个会话（${reasonOf(error)}）` }
        }
        return problem(`宿主创建结果不明（${reasonOf(error)}）`)
      }
      return problem('宿主创建结果不明：没有拿到这个身份对应的会话')
    },

    async resumeRoot({ id }) {
      const reserved = textOf(id)
      if (reserved === '') return problem('恢复执行根必须给出预留的会话身份')
      if (agentOf(reserved) !== null) return { ok: true, id: reserved, alreadyLive: true }
      const agents = service('agents')
      if (agents === null || typeof agents.resume !== 'function') return problem('宿主没有会话恢复服务')
      try {
        const handle = await agents.resume({ resumeSessionId: reserved })
        const agent = isPlainObject(handle) ? handle.agent : null
        if (isPlainObject(agent) && textOf(agent.id) === reserved) return { ok: true, id: reserved }
      } catch (error) {
        return problem(`宿主没能按原身份恢复这个会话（${reasonOf(error)}）`)
      }
      return problem('宿主恢复结果不明：没有拿到这个身份对应的会话')
    },

    async rootOf(id) {
      const agent = agentOf(id)
      if (agent === null) return problem('这个会话现在不在线')
      const subagents = service('subagents')
      if (subagents === null || typeof subagents.rootOf !== 'function') return problem('宿主没有会话归属服务')
      try {
        const root = subagents.rootOf(agent)
        if (!isPlainObject(root) || textOf(root.id) === '') return problem('宿主没有回答这个会话的根')
        return { ok: true, rootId: textOf(root.id) }
      } catch (error) {
        return problem(`宿主没能回答这个会话的根（${reasonOf(error)}）`)
      }
    },

    async descendantsOf(rootId, signal) {
      const subagents = service('subagents')
      if (subagents === null || typeof subagents.listDescendants !== 'function') {
        return problem('宿主没有会话树列表服务')
      }
      const carrier = signal ?? new AbortController().signal
      try {
        const rows = await subagents.listDescendants(textOf(rootId), carrier)
        if (!Array.isArray(rows)) return problem('宿主会话树没有返回列表')
        const ids = []
        let diagnostics = 0
        for (const row of rows) {
          if (!isPlainObject(row)) continue
          if (row.kind === 'child' && textOf(row.id) !== '') ids.push(textOf(row.id))
          else diagnostics += 1
        }
        return { ok: true, ids, diagnostics }
      } catch (error) {
        return problem(`宿主没能列出这个会话的子树（${reasonOf(error)}）`)
      }
    },

    async teamEnabled(id) {
      const agent = agentOf(id)
      if (agent === null) return problem('这个会话现在不在线')
      const teams = service('agentTeams')
      if (teams === null || typeof teams.isEnabled !== 'function') return problem('宿主没有原生团队服务')
      try {
        return { ok: true, enabled: teams.isEnabled(agent) === true }
      } catch (error) {
        return problem(`宿主没能回答团队开关（${reasonOf(error)}）`)
      }
    },

    async setTeamEnabled(id, enabled) {
      const agent = agentOf(id)
      if (agent === null) return problem('这个会话现在不在线')
      const teams = service('agentTeams')
      if (teams === null || typeof teams.setEnabled !== 'function') return problem('宿主没有原生团队服务')
      try {
        await teams.setEnabled(agent, enabled === true)
        return { ok: true }
      } catch (error) {
        return problem(`宿主没能切换团队开关（${reasonOf(error)}）`)
      }
    },

    async deliver({ id, message, wake }) {
      const agent = agentOf(id)
      if (agent === null) return { ok: false, accepted: false, problem: '目标会话现在不在线' }
      const senderSessionId = textOf(message?.senderSessionId)
      const text = textOf(message?.text)
      const key = textOf(message?.key)
      if (senderSessionId === '' || text === '' || key === '') {
        return { ok: false, accepted: false, problem: '中继消息必须带发送根、正文和去重键' }
      }
      // A message this key already waits in the target's inbox is never queued twice.
      const inbox = isPlainObject(agent.inbox) ? agent.inbox : null
      const pending = []
      if (inbox !== null && Array.isArray(inbox.nextTurn)) pending.push(...inbox.nextTurn)
      if (inbox !== null && Array.isArray(inbox.nextStep)) pending.push(...inbox.nextStep)
      for (const item of pending) {
        if (relayKeyOfMessage(item) === key) {
          return { ok: false, accepted: false, duplicate: true, problem: '这条消息已经在目标收件箱里等着' }
        }
      }
      const built = userMessageOf({ senderSessionId, text: message.text })
      try {
        if (wake === true) {
          if (typeof agent.followup !== 'function') return { ok: false, accepted: false, problem: '宿主没有收件箱唤醒入口' }
          agent.followup(built)
        } else {
          if (typeof agent.send !== 'function') return { ok: false, accepted: false, problem: '宿主没有收件箱投递入口' }
          agent.send(built, 'next-turn', false)
        }
      } catch (error) {
        // The outcome is unknown: a queue write may have happened before the failure.
        return problem(`宿主投递结果不明（${reasonOf(error)}）`)
      }
      return { ok: true, messageId: textOf(built.id) }
    },

    async withdraw({ id, messageId }) {
      const agent = agentOf(id)
      if (agent === null) return problem('这个会话现在不在线')
      if (!isPlainObject(agent.inbox) || typeof agent.inbox.remove !== 'function') {
        return problem('宿主没有收件箱撤回入口')
      }
      try {
        return { ok: true, removed: agent.inbox.remove(textOf(messageId)) === true }
      } catch (error) {
        return problem(`宿主没能撤回这条待收消息（${reasonOf(error)}）`)
      }
    },

    async observeMessage({ id, messageId }) {
      const wanted = textOf(messageId)
      if (wanted === '') return problem('读件必须给出消息标识')
      let read
      try {
        read = await eventsOf(textOf(id))
      } catch (error) {
        return problem(`宿主没能读这个会话的日志（${reasonOf(error)}）`)
      }
      if (read.ok !== true) return read
      for (const event of read.events) {
        const record = recordOfEvent(event)
        if (record !== null && record.id === wanted) return { ok: true, message: record }
      }
      return { ok: true, message: null }
    },

    subscribe(listener) {
      const dispose = () => {}
      dispose.attached = false
      if (typeof listener !== 'function' || typeof ctx?.on !== 'function') return dispose
      const kinds = new Map([
        ['agent/inbox/inserted', 'inbox-inserted'],
        ['agent/inbox/claimed', 'inbox-claimed'],
        ['agent/inbox/discarded', 'inbox-discarded']
      ])
      const removers = []
      let active = true
      const release = () => {
        active = false
        for (const off of removers) {
          try {
            off()
          } catch {
            /* releasing one listener must not skip the others */
          }
        }
      }
      try {
        for (const [event, kind] of kinds) {
          const off = ctx.on(event, (payload) => {
            if (!active) return
            try {
              const agent = isPlainObject(payload) ? payload.agent : null
              const message = isPlainObject(payload) ? payload.message : null
              if (!isPlainObject(agent) || !isPlainObject(message) || textOf(message.id) === '') return
              listener({
                kind,
                agentId: textOf(agent.id),
                message: {
                  id: textOf(message.id),
                  source: isPlainObject(message.source) ? message.source : null,
                  text: textOfMessage(message)
                }
              })
            } catch {
              /* a host event handler never throws into the host */
            }
          })
          // A registration that answers with nothing is a half subscription: fail closed and make
          // whatever the host already attached inert.
          if (typeof off !== 'function') {
            release()
            return dispose
          }
          removers.push(off)
        }
      } catch {
        release()
        return dispose
      }
      const attached = () => {
        release()
      }
      attached.attached = true
      return attached
    }
  }
}

/**
 * Build the coordinator over one host session adapter, one project authorization judgement and one
 * host-controlled record.
 * @param options - `{ sessions, authority, journal, models, now }`; `models` names the model of each
 *   root (`{ technical, execution }`) and `now` is the clock
 * @returns `{ upgrade, confirm, openExecution, relay, reconcile, dispose }`
 */
export function createDualLeadCoordinator({
  sessions = null, authority = null, journal = null, holds = null, models = null, now = null,
  suspensionFacts = null
} = {}) {
  if (!isPlainObject(sessions)) throw new Error('双根协调器必须拿到宿主会话适配器 sessions')
  if (!isPlainObject(authority)) throw new Error('双根协调器必须拿到项目授权判据 authority')
  if (!isPlainObject(journal)) throw new Error('双根协调器必须拿到宿主控制记录 journal')
  const clock = typeof now === 'function' ? now : () => new Date().toISOString()
  const configuredModels = isPlainObject(models) ? models : {}
  const locks = new Map()
  const inFlight = new Map()
  const keyScopes = new Map()
  const messageScopes = new Map()
  const timers = new Set()
  let subscription = null
  let disposed = false

  /** A refusal the caller can read. */
  const refuse = (reason, extra = {}) => ({ ok: false, reason, ...extra })

  /** One port call that never throws across the boundary. */
  const callPort = async (port, name, args) => {
    const fn = isPlainObject(port) ? port[name] : undefined
    if (typeof fn !== 'function') return { ok: false, problem: `宿主没有提供 ${name}` }
    try {
      const result = await fn.apply(port, args)
      if (!isPlainObject(result)) return { ok: false, problem: `${name} 没有返回结果对象` }
      return result
    } catch (error) {
      return { ok: false, problem: `${name} 调用失败（${reasonOf(error)}）` }
    }
  }

  /** The reason a port answered about another module or generation, or an empty string. */
  const scopeProblemOf = (result, scope) => {
    if (!isPlainObject(result.scope)) return ''
    const answered = scopeOf(result.scope)
    if (answered === null || !sameScope(answered, scope)) return '宿主回答的是另一个模块或代次'
    return ''
  }

  /** Run one read-and-write section of a scope alone. */
  const withLock = (scope, operation) => {
    const key = `${scope.moduleRef}#${scope.planGeneration}`
    const previous = locks.get(key) ?? Promise.resolve()
    const result = previous.then(() => operation())
    const chain = result.then(() => {}, () => {})
    locks.set(key, chain)
    chain.then(() => {
      if (locks.get(key) === chain) locks.delete(key)
    })
    return result
  }

  /** The facts of one scope, or the reason they cannot be read. */
  const readFacts = async (scope) => {
    const result = await callPort(journal, 'entries', [scope])
    if (result.ok !== true) return { ok: false, reason: `读不到宿主记录（${textOf(result.problem) || '未知原因'}）` }
    const mismatch = scopeProblemOf(result, scope)
    if (mismatch !== '') return { ok: false, reason: mismatch }
    if (!Array.isArray(result.entries)) return { ok: false, reason: '宿主记录没有返回条目列表' }
    const entries = []
    for (const entry of result.entries) {
      if (!isPlainObject(entry)) continue
      // Every record names its module and generation; anything else is not this scope's record.
      const own = scopeOf(entry.scope) ?? scopeOf(entry)
      if (own === null || !sameScope(own, scope)) {
        return { ok: false, reason: '宿主记录里有一条没有写明代次或不属于这一代的条目' }
      }
      entries.push(entry)
    }
    return { ok: true, entries }
  }

  /** Append one fact to the host record. */
  const appendFact = async (scope, fact) => {
    if (disposed) return { ok: false, reason: '协调器已经释放' }
    const entry = {
      ...fact,
      schema: DUAL_LEAD_SCHEMA,
      scope,
      moduleRef: scope.moduleRef,
      planGeneration: scope.planGeneration,
      at: clock()
    }
    const result = await callPort(journal, 'append', [entry])
    if (result.ok !== true) return { ok: false, reason: `写不进宿主记录（${textOf(result.problem) || '未知原因'}）` }
    const mismatch = scopeProblemOf(result, scope)
    if (mismatch !== '') return { ok: false, reason: mismatch }
    return { ok: true, entry }
  }

  /** The current project authorization of one scope. */
  const authorizationOf = async (scope) => {
    const result = await callPort(authority, 'current', [scope])
    if (result.ok !== true) return { ok: false, reason: `读不到项目授权（${textOf(result.problem) || '未知原因'}）` }
    const mismatch = scopeProblemOf(result, scope)
    if (mismatch !== '') return { ok: false, reason: mismatch }
    const state = textOf(result.state)
    if (state !== 'granted' && state !== 'revoked' && state !== 'closed' && state !== 'absent'
      && state !== 'unknown') {
      return { ok: false, reason: '项目授权状态无法识别' }
    }
    // An authorization that is not held by the persistent holder is not an answer at all.
    if (result.persisted === false) {
      return { ok: false, reason: '项目授权没有接到持久持有，状态不可信' }
    }
    return {
      ok: true,
      state,
      version: result.version === undefined ? null : result.version,
      subject: textOf(result.subject?.rootId)
    }
  }

  /** Whether one host operation reference still stands for this caller. */
  const operationOf = async (scope, operationId, kind, callerId) => {
    const result = await callPort(authority, 'operation', [{ scope, operationId, kind, callerId }])
    if (result.ok !== true) return { ok: false, reason: `读不到宿主操作（${textOf(result.problem) || '未知原因'}）` }
    const mismatch = scopeProblemOf(result, scope)
    if (mismatch !== '') return { ok: false, reason: mismatch }
    if (result.valid !== true) {
      return { ok: false, reason: `宿主操作 ${operationId} 现在不能用于这次调用（${textOf(result.state) || '未通过校验'}）` }
    }
    return {
      ok: true,
      version: result.version === undefined ? null : result.version,
      subject: textOf(result.subject?.rootId),
      at: textOf(result.at)
    }
  }

  /** Whether the record says this scope was revoked or closed. */
  const closedOf = (entries) => entries.some((entry) => entry.kind === 'revoke' || entry.kind === 'closed')

  /** The active confirmation of a scope, or null. */
  const confirmationOf = (entries) => latestOf(entries, 'confirmation')

  /** The confirmation key the active confirmation carries. */
  const activeConfirmationKeyOf = (entries) => textOf(confirmationOf(entries)?.confirmationKey)

  /** Whether one caller session is a live root of the host. */
  const liveRootOf = async (callerId) => {
    const live = await callPort(sessions, 'live', [callerId])
    if (live.ok !== true) return { ok: false, reason: `调用者会话现在不在线（${textOf(live.problem) || '未知原因'}）` }
    const root = await callPort(sessions, 'rootOf', [callerId])
    if (root.ok !== true) return { ok: false, reason: `读不到调用者的会话归属（${textOf(root.problem) || '未知原因'}）` }
    if (textOf(root.rootId) !== callerId) return { ok: false, reason: '调用者不是根会话，不能承担这一侧' }
    return { ok: true, rootId: callerId }
  }

  /**
   * Book one key atomically and durably: the persistent holder first, and the host record only when
   * that record is durable itself. Memory is never the authority for a cross-process claim.
   */
  const reserveOf = async (scope, key, value) => {
    if (isPlainObject(holds) && typeof holds.acquire === 'function') {
      const held = await callPort(holds, 'acquire', [{ scope, key, value }])
      if (held.ok !== true) return { ok: false, reason: `没能向持久持有方预留（${textOf(held.problem) || '未知原因'}）` }
      if (held.durable !== true) return { ok: false, reason: '持久持有方的预留不保证跨进程，不能当作权威去重' }
      return {
        ok: true,
        reserved: held.held === true,
        existing: isPlainObject(held.existing) ? held.existing : null
      }
    }
    if (typeof journal.reserve !== 'function') {
      return { ok: false, reason: '没有可信的持久原子预留：宿主记录和持久持有方都没有提供' }
    }
    const result = await callPort(journal, 'reserve', [{ scope, key, value }])
    if (result.ok !== true) return { ok: false, reason: `没能原子预留（${textOf(result.problem) || '未知原因'}）` }
    if (textOf(result.atomic) !== 'durable') {
      return { ok: false, reason: '宿主记录的预留只在进程内有效，不能当作权威去重' }
    }
    return {
      ok: true,
      reserved: result.reserved === true,
      existing: isPlainObject(result.existing) ? result.existing : null
    }
  }

  /** The checks every side effect has to pass at the moment it happens. */
  const effectiveGate = async (scope, { operationId, kind, callerId, confirmationKey = '', needSubscription = false }) => {
    const current = await readFacts(scope)
    if (current.ok !== true) return { ok: false, reason: current.reason }
    const entries = current.entries
    if (closedOf(entries)) return { ok: false, reason: '这一片已经撤权或关闭' }
    const confirmation = confirmationOf(entries)
    if (confirmation === null) return { ok: false, reason: '开工确认已经不存在' }
    if (confirmationKey !== '' && textOf(confirmation.confirmationKey) !== confirmationKey) {
      return { ok: false, reason: '开工确认已经换过' }
    }
    if (textOf(confirmation.callerId) !== callerId) {
      return { ok: false, reason: '这次调用的会话不是确认开工的技术根' }
    }
    if (executionRootOf(entries) === callerId) return { ok: false, reason: '执行根不能代替技术根' }
    const operation = await operationOf(scope, operationId, kind, callerId)
    if (operation.ok !== true) return { ok: false, reason: operation.reason }
    const authorization = await authorizationOf(scope)
    if (authorization.ok !== true) return { ok: false, reason: authorization.reason }
    if (authorization.state !== 'granted') return { ok: false, reason: `项目授权现在是「${authorization.state}」` }
    if (authorization.version !== confirmation.authorityVersion) {
      return { ok: false, reason: '项目授权已经换过版本' }
    }
    if (needSubscription && subscription === null) {
      return { ok: false, reason: '宿主收件箱事件没有接上，不能开工' }
    }
    return { ok: true, entries, confirmation }
  }

  /** Remember one bound identity, without letting the index grow without end. */
  const remember = (map, id, value) => {
    map.set(id, value)
    if (map.size > INDEX_LIMIT) map.delete(map.keys().next().value)
  }

  /** Attach the host inbox events once a pair is authorized. */
  const ensureSubscription = () => {
    if (subscription !== null || disposed) return
    if (typeof sessions.subscribe !== 'function') return
    let dispose = null
    try {
      dispose = sessions.subscribe((event) => {
        void onHostEvent(event)
      })
    } catch {
      return
    }
    if (typeof dispose !== 'function' || dispose.attached === false) {
      if (typeof dispose === 'function') {
        try {
          dispose()
        } catch {
          /* releasing a listener that never attached changes nothing */
        }
      }
      return
    }
    subscription = dispose
  }

  /** Route one normalized host event into the coordinator without ever throwing into the host. */
  const onHostEvent = async (event) => {
    try {
      if (disposed || !isPlainObject(event)) return
      const kind = textOf(event.kind)
      if (kind !== 'inbox-inserted' && kind !== 'inbox-claimed' && kind !== 'inbox-discarded') return
      const agentId = textOf(event.agentId)
      const message = isPlainObject(event.message) ? event.message : null
      if (agentId === '' || message === null || textOf(message.id) === '') return
      await relay({ kind: 'inbox', phase: kind.slice('inbox-'.length), agentId, message })
    } catch {
      /* a host event handler never changes the host's own outcome */
    }
  }

  /** One relay fact: a record with the changed fields on top. */
  const relayFact = (record, patch) => ({ ...record, kind: 'relay', ...patch })

  /** Void everything that still waits for the target, and say so in the record. */
  const voidPending = async (scope, entries, reason) => {
    for (const record of relayRecordsOf(entries).values()) {
      const state = textOf(record.state)
      if (!PENDING_STATES.has(state)) continue
      const messageId = textOf(record.messageId)
      if (messageId !== '' && state !== 'requested') {
        await callPort(sessions, 'withdraw', [{ id: textOf(record.targetRootId), messageId }])
      }
      await appendFact(scope, relayFact(record, { state: 'void', reason }))
    }
  }

  /** The distinct technical roots the durable `root-upgraded` ledger records for one scope. */
  const upgradedRootsOf = (entries) => [...new Set(allOf(entries, 'root-upgraded')
    .map((entry) => textOf(entry?.technicalRootId))
    .filter((id) => id !== ''))]

  /** Why the recorded technical roots refuse this caller, or '' when the caller may proceed. */
  const upgradedRootsProblemOf = (roots, callerId) => {
    if (roots.length > 1) {
      return '这个范围的技术根记录互相矛盾（出现了多个不同会话）：先人工核对记录；这次没有换模型，也没有写升级记录'
    }
    if (roots.length === 1 && roots[0] !== callerId) {
      return '这个范围已经有技术根；另一个会话不能重复升级覆盖它；这次没有换模型，也没有写升级记录'
    }
    return ''
  }

  /**
   * Book the one durable technical-root identity of this scope before any model switch or ledger write.
   *
   * The persistent reserve is the cross-process admission point: it uses the same trusted durable
   * ledger as the pairing (`reserveOf` -> journal.reserve -> holdAuthority.reserve) and atomically
   * hands the scope's technical-root claim to exactly one caller. The claim identifies the root by its
   * session id and never by the request/operation number: the same root can always continue a failed
   * or interrupted attempt under a new operation, while another root can never take the identity.
   * A missing, non-durable, malformed or conflicting claim is a refusal, never a grant, and nothing
   * here changes the caller's model or appends a ledger entry.
   * @param scope - `{ moduleRef, planGeneration }`
   * @param callerId - the calling ordinary root session
   * @param operationId - the host operation id, stored for trace only and never used to choose a winner
   * @returns `{ ok: true, reserved }` or `{ ok: false, reason }`
   */
  const claimTechnicalRootOf = async (scope, callerId, operationId) => {
    const value = { technicalRootId: callerId, operationId, reservedAt: clock() }
    let claim = await reserveOf(scope, 'technical-root', value)
    if (claim.ok !== true) {
      return {
        ok: false,
        reason: `${claim.reason}；不能确认这个范围的技术根身份，这次没有换模型，也没有写升级记录`
      }
    }
    if (claim.reserved === true) return { ok: true, reserved: true }
    let existing = isPlainObject(claim.existing) ? claim.existing : null
    let holder = textOf(existing?.technicalRootId)
    // A durable port may have created the claim record a moment before its value became readable
    // (exclusive create then write). Re-read a few times before calling the existing claim malformed:
    // this only reads the same record, never overwrites it and never chooses a winner.
    for (let attempt = 0; holder === '' && attempt < 5; attempt += 1) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 15))
      claim = await reserveOf(scope, 'technical-root', value)
      if (claim.ok !== true) break
      if (claim.reserved === true) return { ok: true, reserved: true }
      existing = isPlainObject(claim.existing) ? claim.existing : null
      holder = textOf(existing?.technicalRootId)
    }
    if (holder === '') {
      return {
        ok: false,
        reason: '这个范围的技术根预留读不出来（缺少技术根身份）；不能确认这份预留属于谁，不抢占、不换模型、不写升级记录'
      }
    }
    if (holder !== callerId) {
      return {
        ok: false,
        reason: '这个范围的技术根身份已经被另一个会话持久预留；不能重复升级或覆盖它；这次没有换模型，也没有写升级记录'
      }
    }
    // Same root already holds the durable claim (a retry or a continuation after an interrupted
    // attempt). The operation number is deliberately not compared, so a new request from this same
    // root is still able to continue.
    return { ok: true, reserved: false }
  }

  /** Upgrade the calling ordinary session into the technical root: same session, target model only. */
  const upgrade = async (facts) => {
    if (disposed) return refuse('协调器已经释放')
    const scope = scopeOf(facts?.scope)
    if (scope === null) return refuse('这次升级没有给出模块和代次')
    const callerId = callerOf(facts)
    const operationId = textOf(facts?.operation?.id)
    if (callerId === '' || operationId === '') return refuse('这次升级没有给出调用者和宿主操作')
    const kind = textOf(facts?.operation?.kind)
    if (kind !== '' && kind !== 'upgrade') return refuse('这次宿主操作不是升级')
    const selection = isPlainObject(facts?.selection)
      ? facts.selection
      : (isPlainObject(configuredModels.technical) ? configuredModels.technical : null)
    if (selection === null || textOf(selection.provider) === '' || textOf(selection.model) === '') {
      return refuse('升级必须给出目标会话的模型选择；没有就保持原样，不猜')
    }
    const operation = await operationOf(scope, operationId, 'upgrade', callerId)
    if (operation.ok !== true) return refuse(operation.reason)
    const authorization = await authorizationOf(scope)
    if (authorization.ok !== true) return refuse(authorization.reason)
    if (authorization.state !== 'granted') return refuse(`项目授权现在是「${authorization.state}」，不能升级会话`)
    const root = await liveRootOf(callerId)
    if (root.ok !== true) return refuse(root.reason)
    const binding = bindingOf(facts)
    // The durable `root-upgraded` ledger, not the order a port enumerates held grants in, decides who
    // already holds the technical role. Ownership is judged and the ledger is published under the same
    // scope lock, before any model switch: another root's repeated upgrade is refused without touching
    // its model, and a concurrent upgrade racing through this coordinator sees the published root.
    // Across processes the in-process lock is not enough: the scope's single durable technical-root
    // claim is taken from the trusted persistent ledger before the model switch or any append, so
    // exactly one concurrent caller is admitted and every other caller is refused before it can
    // change its model or leave a grant behind.
    const decided = await withLock(scope, async () => {
      // 1. Check the existing ledger first: an old single root is never taken over and a contradictory
      //    ledger is never built on.
      const current = await readFacts(scope)
      if (current.ok !== true) return current
      const beforeProblem = upgradedRootsProblemOf(upgradedRootsOf(current.entries), callerId)
      if (beforeProblem !== '') return { ok: false, reason: beforeProblem }
      // 2. Cross-process admission: atomically claim the one durable technical-root identity. A
      //    competing root loses here and returns before selectModel and before any append.
      const claim = await claimTechnicalRootOf(scope, callerId, operationId)
      if (claim.ok !== true) return claim
      // 3. Re-read after the claim: an older writer that does not use the claim could have appended a
      //    different root while the reserve awaited; never append on top of that.
      const claimed = await readFacts(scope)
      if (claimed.ok !== true) return claimed
      const claimedProblem = upgradedRootsProblemOf(upgradedRootsOf(claimed.entries), callerId)
      if (claimedProblem !== '') return { ok: false, reason: claimedProblem }
      const previous = latestOf(claimed.entries, 'root-upgraded')
      const same = previous !== null
        && textOf(previous.technicalRootId) === callerId
        && textOf(previous.operationId) === operationId
        && textOf(previous.selection?.model) === textOf(selection.model)
        && textOf(previous.selection?.provider) === textOf(selection.provider)
        && bindingProblemOf(previous.binding, binding) === ''
      // Same-root retries and recovery still re-apply the same session-local model selection.
      const selected = await callPort(sessions, 'selectModel', [callerId, selection])
      if (selected.ok !== true) {
        return { ok: false, reason: `没能只改这个会话的模型（${textOf(selected.problem) || '未知原因'}）` }
      }
      if (same) return { ok: true, entry: previous, selection: selected.selection }
      // An external writer could still have published another root while the model switch awaited:
      // re-read the ledger and never append a second distinct root. Only this caller's own session was
      // touched, and no ledger record or grant is published by that failed attempt.
      const latest = await readFacts(scope)
      if (latest.ok !== true) return { ok: false, reason: latest.reason }
      const after = upgradedRootsOf(latest.entries)
      if (after.some((id) => id !== callerId)) {
        return {
          ok: false,
          reason: '升级期间这个范围出现了另一个技术根：不再追加第二份升级记录；这次没有写升级记录'
        }
      }
      const written = await appendFact(scope, {
        kind: 'root-upgraded',
        technicalRootId: callerId,
        operationId,
        selection: { provider: textOf(selection.provider), model: textOf(selection.model) },
        binding,
        installation: textOf(facts?.installation?.id),
        authorityVersion: operation.version
      })
      if (written.ok !== true) return { ok: false, reason: written.reason }
      return { ok: true, entry: written.entry, selection: selected.selection }
    })
    if (decided.ok !== true) return refuse(decided.reason)
    return {
      ok: true,
      role: 'technical',
      rootId: callerId,
      selection: decided.selection === undefined ? selection : decided.selection
    }
  }

  /** Bind one start confirmation to this scope, generation, design version and real scope. */
  const confirm = async (facts) => {
    if (disposed) return refuse('协调器已经释放')
    const scope = scopeOf(facts?.scope)
    if (scope === null) return refuse('这次确认没有给出模块和代次')
    const callerId = callerOf(facts)
    const operationId = textOf(facts?.operation?.id)
    if (callerId === '' || operationId === '') return refuse('这次确认没有给出调用者和宿主操作')
    const kind = textOf(facts?.operation?.kind)
    if (kind !== '' && kind !== 'start-confirmation') return refuse('这次宿主操作不是开工确认')
    const binding = bindingOf(facts)
    const confirmationKey = confirmationKeyOf(scope, operationId, binding)

    const operation = await operationOf(scope, operationId, 'start-confirmation', callerId)
    if (operation.ok !== true) return refuse(operation.reason)
    const authorization = await authorizationOf(scope)
    if (authorization.ok !== true) return refuse(authorization.reason)
    if (authorization.state !== 'granted') return refuse(`项目授权现在是「${authorization.state}」，不能确认开工`)
    const root = await liveRootOf(callerId)
    if (root.ok !== true) return refuse(root.reason)

    const decided = await withLock(scope, async () => {
      const current = await readFacts(scope)
      if (current.ok !== true) return { ok: false, reason: current.reason }
      const entries = current.entries
      if (executionRootOf(entries) === callerId && callerId !== '') {
        return { ok: false, reason: '执行根不能代替本人确认开工' }
      }
      const upgraded = latestOf(entries, 'root-upgraded')
      const roots = [...new Set(allOf(entries, 'root-upgraded')
        .map((entry) => textOf(entry?.technicalRootId))
        .filter((id) => id !== ''))]
      const upgradedRoot = roots.length === 1 ? roots[0] : ''
      // Only a session this scope really upgraded may confirm: a subject named by the authorization
      // judgement is not a substitute for that record.
      if (roots.length > 1) {
        return { ok: false, reason: '这个范围的技术根记录互相矛盾（出现了多个不同会话）：先人工核对记录，不能确认开工' }
      }
      if (upgradedRoot === '') {
        return { ok: false, reason: '这一片还没有升级过任何会话，不能确认开工' }
      }
      if (upgradedRoot !== callerId) {
        return { ok: false, reason: '这次调用的会话不是本模块记录的技术根' }
      }
      if (authorization.subject !== '' && authorization.subject !== callerId) {
        return { ok: false, reason: '这次调用的会话不是项目授权记录的技术根' }
      }
      // The confirmation may not contradict what the upgrade was approved for.
      const drift = upgradeDriftOf(upgraded?.binding, binding)
      if (drift !== '') return { ok: false, reason: `这次确认的${drift}` }
      const active = confirmationOf(entries)
      if (active !== null && textOf(active.confirmationKey) === confirmationKey) {
        return { ok: true, entry: active, duplicate: true }
      }
      let reservedRootId = reservedRootIdOf(scope, operationId)
      if (active !== null && !closedOf(entries)) {
        const activeSlice = textOf(active.sliceId)
        const requestedSlice = textOf(binding.sliceId)
        const existingRoot = executionRootOf(entries)
        const busy = existingRoot !== '' || latestOf(entries, 'root-create-attempt') !== null
        // A paired technical root may obtain one explicit per-slice confirmation for another Slice: the
        // new record names the same execution root and never widens a scope-level or same-Slice grant.
        // Repeats of the same Slice, scope-level widening and a second root stay refused.
        const anotherSlice = requestedSlice !== '' && activeSlice !== '' && requestedSlice !== activeSlice
        if (busy && !(anotherSlice && existingRoot !== '')) {
          return {
            ok: false,
            reason: anotherSlice
              ? '另一片的开工确认还没有配对执行根；先完成原片确认，再为其他片发起'
              : '这一片或整个范围已经有一份开工确认在用；换设计版本、范围或代次之前先封存并确认停写',
            needsUser: true
          }
        }
        if (anotherSlice && existingRoot !== '') reservedRootId = existingRoot
      }
      const written = await appendFact(scope, {
        kind: 'confirmation',
        confirmationKey,
        operationId,
        callerId,
        ...binding,
        reservedRootId,
        authorityVersion: operation.version,
        subject: operation.subject
      })
      if (written.ok !== true) return { ok: false, reason: written.reason }
      return { ok: true, entry: written.entry, duplicate: false }
    })
    if (decided.ok !== true) return refuse(decided.reason, { needsUser: decided.needsUser === true })
    ensureSubscription()
    const entry = decided.entry
    return {
      ok: true,
      duplicate: decided.duplicate === true,
      reservedRootId: textOf(entry.reservedRootId),
      confirmation: {
        confirmationKey: textOf(entry.confirmationKey),
        operationId: textOf(entry.operationId),
        moduleRef: scope.moduleRef,
        planGeneration: scope.planGeneration,
        sliceId: textOf(entry.sliceId),
        designVersion: textOf(entry.designVersion),
        paths: Array.isArray(entry.paths) ? entry.paths : [],
        authorityVersion: entry.authorityVersion === undefined ? null : entry.authorityVersion
      }
    }
  }

  /** The checks one opening must pass again, right before it produces a side effect. */
  const openingProblemsOf = async (scope, entries, confirmation, operationId, callerId) => {
    const problems = []
    const operation = await operationOf(scope, operationId, 'start-confirmation', callerId)
    if (operation.ok !== true) problems.push(operation.reason)
    const authorization = await authorizationOf(scope)
    if (authorization.ok !== true) problems.push(authorization.reason)
    else {
      if (authorization.state !== 'granted') problems.push(`项目授权现在是「${authorization.state}」`)
      if (authorization.version !== confirmation.authorityVersion) problems.push('项目授权已经换过版本，这次确认不能续用')
    }
    if (closedOf(entries)) problems.push('这一片已经撤权或关闭')
    return { problems, authorization }
  }

  /** Create or recover the execution root of one confirmation, exactly once. */
  const openExecution = async (facts) => {
    if (disposed) return refuse('协调器已经释放')
    const scope = scopeOf(facts?.scope)
    if (scope === null) return refuse('这次开工没有给出模块和代次')
    const callerId = callerOf(facts)
    const operationId = textOf(facts?.operation?.id)
    if (callerId === '' || operationId === '') return refuse('这次开工没有给出调用者和宿主操作')
    const kind = textOf(facts?.operation?.kind)
    if (kind !== '' && kind !== 'start-confirmation') return refuse('这次宿主操作不是开工确认')
    const executionModel = isPlainObject(facts?.selection)
      ? facts.selection
      : (isPlainObject(configuredModels.execution) ? configuredModels.execution : null)
    if (executionModel === null || textOf(executionModel.provider) === '' || textOf(executionModel.model) === '') {
      return refuse('执行根必须有自己的模型选择；没有就拒绝，不继承技术根的模型')
    }

    const checked = await withLock(scope, async () => {
      const current = await readFacts(scope)
      if (current.ok !== true) return { ok: false, reason: current.reason }
      const entries = current.entries
      const confirmation = confirmationOf(entries)
      if (confirmation === null) return { ok: false, reason: '还没有开工确认，不能创建执行根' }
      if (textOf(confirmation.operationId) !== operationId) {
        return { ok: false, reason: '这次开工不是当前这份确认的延续' }
      }
      if (textOf(confirmation.callerId) !== callerId) {
        return { ok: false, reason: '这次调用的会话不是确认开工的技术根' }
      }
      const drift = bindingProblemOf(confirmation, bindingOf(facts))
      if (drift !== '') return { ok: false, reason: `这次开工的${drift}` }
      const { problems } = await openingProblemsOf(scope, entries, confirmation, operationId, callerId)
      if (problems.length > 0) {
        // Only a revoked or closed scope voids what still waits; a healthy retry never does.
        if (closedOf(entries) || problems.some((problem) => problem.includes('授权'))) {
          await voidPending(scope, entries, problems.join('；'))
        }
        return { ok: false, reason: problems.join('；') }
      }
      return { ok: true, entries, confirmation }
    })
    if (checked.ok !== true) return refuse(checked.reason)

    const reservedRootId = textOf(checked.confirmation.reservedRootId)
    if (reservedRootId === '') return refuse('确认记录里没有预留的执行根身份')
    if (reservedRootId === callerId) return refuse('执行根和技术根不能是同一个会话')
    ensureSubscription()

    const pending = inFlight.get(reservedRootId)
    if (pending !== undefined) return pending
    const work = openRoot(scope, checked.confirmation, reservedRootId, facts, executionModel).finally(() => {
      if (inFlight.get(reservedRootId) === work) inFlight.delete(reservedRootId)
    })
    inFlight.set(reservedRootId, work)
    return work
  }

  /** The one place that creates, recovers or refuses the execution root. */
  const openRoot = async (scope, confirmation, reservedRootId, facts, executionModel) => {
    const before = await withLock(scope, async () => {
      const current = await readFacts(scope)
      if (current.ok !== true) return { ok: false, reason: current.reason }
      return {
        ok: true,
        created: latestOf(current.entries, 'root-created'),
        attempted: latestOf(current.entries, 'root-create-attempt'),
        unknown: latestOf(current.entries, 'root-unknown'),
        failed: latestOf(current.entries, 'root-create-failed')
      }
    })
    if (before.ok !== true) return refuse(before.reason)

    /** One fact about this reserved identity, written under the scope lock. */
    const noteRoot = (kind, extra = {}) => withLock(scope, () => appendFact(scope, {
      kind,
      reservedRootId,
      operationId: textOf(confirmation.operationId),
      ...extra
    }))

    let created = false
    let recovered = false
    const operationId = textOf(confirmation.operationId)
    const confirmationKey = textOf(confirmation.confirmationKey)
    const technicalRootId = textOf(confirmation.callerId)
    // One root per scope: the reservation belongs to the scope, not to one operation.
    const holder = await reserveOf(scope, 'pair-root', { operationId, reservedRootId })
    if (holder.ok !== true) return refuse(holder.reason)
    if (!holder.reserved && textOf(holder.existing?.operationId) !== operationId
      && textOf(holder.existing?.reservedRootId) !== reservedRootId) {
      return refuse('这一片的执行根已经由另一个操作持有；先按原身份核对，不要再创建', { unknown: true })
    }
    if (before.created !== null && textOf(before.created.reservedRootId) === reservedRootId) {
      recovered = true
    } else if (!holder.reserved || before.unknown !== null || (before.attempted !== null && before.failed === null)) {
      // The identity is already reserved by an earlier attempt of ours, or its outcome is unknown:
      // query the reserved identity, never create again.
      const live = await callPort(sessions, 'live', [reservedRootId])
      if (live.ok !== true) {
        return refuse('上一次创建执行根的结果不明；先按预留身份核对现场，不要再创建', { unknown: true })
      }
      const written = await noteRoot('root-created', { created: false, recovered: true })
      if (written.ok !== true) return refuse(written.reason)
      recovered = true
    } else {
      // Last check before the effect: role, operation, version and the host subscription.
      const gate = await effectiveGate(scope, {
        operationId,
        kind: 'start-confirmation',
        callerId: technicalRootId,
        confirmationKey,
        needSubscription: true
      })
      if (gate.ok !== true) return refuse(gate.reason)
      const attempt = await noteRoot('root-create-attempt')
      if (attempt.ok !== true) return refuse(attempt.reason)
      let result
      try {
        result = await sessions.createRoot({ id: reservedRootId, cwd: textOf(facts?.cwd) })
      } catch (error) {
        result = { ok: false, problem: reasonOf(error) }
      }
      if (!isPlainObject(result) || result.ok !== true) {
        const certain = isPlainObject(result) && result.created === false
        const written = await noteRoot(certain ? 'root-create-failed' : 'root-unknown', {
          reason: textOf(isPlainObject(result) ? result.problem : '')
        })
        if (!certain) {
          return refuse('创建执行根的结果不明；保留这次身份以便查询，不再创建', {
            unknown: true,
            ...(written.ok === true ? {} : { reason: written.reason })
          })
        }
        return refuse(`宿主没有创建出执行根（${textOf(result.problem) || '未知原因'}）`)
      }
      const written = await noteRoot('root-created', { created: true, recovered: false })
      if (written.ok !== true) return refuse(written.reason)
      created = true
    }

    // A root that exists but is not live in this process is recovered under the same identity.
    const live = await callPort(sessions, 'live', [reservedRootId])
    if (live.ok !== true) {
      const resumed = await callPort(sessions, 'resumeRoot', [{ id: reservedRootId }])
      if (resumed.ok !== true) {
        return refuse(`执行根现在不在线，按原身份也没能恢复（${textOf(resumed.problem) || '未知原因'}）`, { unknown: true })
      }
      recovered = true
    }

    const rootOf = await callPort(sessions, 'rootOf', [reservedRootId])
    if (rootOf.ok !== true || textOf(rootOf.rootId) !== reservedRootId) {
      return refuse('执行根不是独立的根会话，不能开工')
    }
    const descendants = await callPort(sessions, 'descendantsOf', [technicalRootId])
    if (descendants.ok !== true) return refuse(`读不到技术根的会话树（${textOf(descendants.problem) || '未知原因'}）`)
    if (Array.isArray(descendants.ids) && descendants.ids.includes(reservedRootId)) {
      return refuse('执行根挂在技术根的会话树里，不是独立根，不能开工')
    }

    const selected = await callPort(sessions, 'selectModel', [reservedRootId, executionModel])
    if (selected.ok !== true) return refuse(`没能给执行根选定模型（${textOf(selected.problem) || '未知原因'}）`)
    const current = await callPort(sessions, 'modelOf', [reservedRootId])
    const applied = isPlainObject(current.selection) ? current.selection : null
    if (current.ok !== true || applied === null
      || textOf(applied.provider) !== textOf(executionModel.provider)
      || textOf(applied.model) !== textOf(executionModel.model)) {
      return refuse('执行根实际生效的模型和指定的不一样，不能开工')
    }

    // Last check before the team switch: the same gate, at the moment the effect happens.
    const last = await effectiveGate(scope, {
      operationId,
      kind: 'start-confirmation',
      callerId: technicalRootId,
      confirmationKey,
      needSubscription: true
    })
    if (last.ok !== true) return refuse(last.reason)

    const team = await callPort(sessions, 'setTeamEnabled', [reservedRootId, true])
    if (team.ok !== true) return refuse(`没能给执行根打开原生团队（${textOf(team.problem) || '未知原因'}）`)
    const enabled = await callPort(sessions, 'teamEnabled', [reservedRootId])
    if (enabled.ok !== true || enabled.enabled !== true) return refuse('执行根的原生团队没有真正打开，不能开工')

    return {
      ok: true,
      executionRootId: reservedRootId,
      technical: { rootId: technicalRootId },
      execution: { rootId: reservedRootId, created, recovered },
      team: { enabled: true }
    }
  }

  /** Relay one request or one host inbox observation. */
  const relay = async (event) => {
    if (disposed) return refuse('协调器已经释放')
    if (!isPlainObject(event)) return refuse('这次中继没有给出事件')
    if (textOf(event.kind) === 'request') return relayRequest(event)
    if (textOf(event.kind) === 'inbox') return relayInbox(event)
    return refuse('这次中继的事件类型无法识别')
  }

  /** One cross-root request: verify its host records, book it once, and deliver it through the inbox. */
  const relayRequest = async (event) => {
    const scope = scopeOf(event.scope)
    if (scope === null) return refuse('这次中继没有给出模块和代次')
    if (event.body !== undefined) return refuse('中继正文由宿主原件拼装，不能自带正文')
    const action = textOf(event.action)
    const sources = Array.isArray(event.sources) ? event.sources.filter(isPlainObject) : []
    if (sources.length === 0) return refuse('这次中继没有给出任何源记录')
    const sourceRootId = textOf(sources[0].rootId)
    if (sourceRootId === '' || sources.some((item) => textOf(item.rootId) !== sourceRootId)) {
      return refuse('这次中继的源记录必须同属一个根')
    }
    const sourceMessageIds = sources.map((item) => textOf(item.messageId))
    if (sourceMessageIds.some((id) => id === '')) return refuse('这次中继的源记录没有给出消息标识')
    const task = isPlainObject(event.task)
      ? {
        taskId: textOf(event.task.taskId),
        attemptId: textOf(event.task.attemptId),
        round: Number.isInteger(event.task.round) ? event.task.round : null
      }
      : null
    if (task !== null && (task.taskId === '' || task.attemptId === '' || task.round === null || task.round < 0)) {
      return refuse('这次中继的任务、尝试或轮次写得不完整')
    }

    const current = await readFacts(scope)
    if (current.ok !== true) return refuse(current.reason)
    const entries = current.entries
    const confirmation = confirmationOf(entries)
    if (confirmation === null) return refuse('这一片还没有开工确认，不能中继')
    const technicalRootId = technicalRootOf(entries)
    const executionRootId = executionRootOf(entries)
    if (technicalRootId === '' || executionRootId === '') return refuse('两个根还没有都就位，不能中继')

    const authorization = await authorizationOf(scope)
    if (authorization.ok !== true) return refuse(authorization.reason)
    if (authorization.state !== 'granted' || closedOf(entries)) {
      await withLock(scope, async () => {
        const reread = await readFacts(scope)
        if (reread.ok === true) await voidPending(scope, reread.entries, '授权已撤或已关闭')
      })
      return refuse('项目授权已撤或已关闭，未投递的消息作废，不再中继')
    }

    if (NEVER_ACTIONS.has(action)) return refuse('普通进度只留在执行端和任务视图，不跨根、不唤醒')
    if (SELF_ACTIONS.has(action)) return { ok: true, delivered: false, routing: 'self' }
    if (NEEDS_USER_ACTIONS.has(action)) {
      return refuse('契约、范围、预算或重大风险的变化要本人确认，不能自动跨根批准', { needsUser: true })
    }
    const route = ROUTING[action]
    if (route === undefined) return refuse('这次中继的动作不在允许跨根的范围内')
    const expectedSource = route.from === 'technical' ? technicalRootId : executionRootId
    const targetRootId = route.to === 'technical' ? technicalRootId : executionRootId
    if (sourceRootId !== expectedSource) {
      return refuse(route.from === 'technical'
        ? '只有技术根本人记录的内容才能中继给执行端'
        : '只有执行根自己记录的内容才能中继给技术端')
    }

    // Every source must be a real record of that root, of a kind this action may carry, with a
    // source the host itself wrote. Model text never stands in for a decision.
    const texts = []
    for (const messageId of sourceMessageIds) {
      const observed = await callPort(sessions, 'observeMessage', [{ id: sourceRootId, messageId }])
      if (observed.ok !== true) return refuse(`读不到源记录的宿主记录（${textOf(observed.problem) || '未知原因'}）`)
      const record = isPlainObject(observed.message) ? observed.message : null
      if (record === null || textOf(record.id) !== messageId) {
        return refuse('源记录不在宿主的会话记录里，不能当作这次中继的来源')
      }
      const kind = textOf(record.kind)
      if (!route.kinds.includes(kind)) {
        return refuse(`这类动作不能以${kind === 'assistant' ? '模型回答' : '这条记录'}为来源`)
      }
      const source = isPlainObject(record.source) ? record.source : null
      if (source === null) return refuse('源记录没有宿主写下的来源，不能中继')
      const sourceKind = textOf(source.kind)
      // A record another root relayed is never the person's own decision.
      if (action === 'decision' && sourceKind !== 'user') {
        return refuse('只有本人输入的记录才能当作决定中继')
      }
      if (kind === 'user' && sourceKind !== 'user' && sourceKind !== 'agent-message') {
        return refuse('源记录的来源不是本人或另一条根会话，不能中继')
      }
      if (kind === 'user' && sourceKind === 'agent-message'
        && ![technicalRootId, executionRootId].includes(textOf(source.senderSessionId))) {
        return refuse('源记录来自这对根之外，不能中继')
      }
      texts.push(`【中继记录 ${sourceRootId}/${messageId}】\n${textOfMessage(record)}`)
    }

    if (task !== null) {
      for (const entry of allOf(entries, 'relay')) {
        if (textOf(entry.taskId) !== task.taskId) continue
        const round = Number.isInteger(entry.round) ? entry.round : null
        if (round === null) continue
        if (round > task.round) return refuse('这条消息属于已经过去的轮次，属于迟到件')
        if (round === task.round && textOf(entry.attemptId) !== task.attemptId) {
          return refuse('同一任务同一轮出现了另一个尝试，不能确定当前尝试')
        }
      }
    }

    const key = digestOf([
      scope.moduleRef,
      scope.planGeneration,
      action,
      sourceRootId,
      targetRootId,
      [...sourceMessageIds].sort(),
      task?.taskId ?? '',
      task?.attemptId ?? '',
      task?.round ?? ''
    ]).slice(0, 32)
    const body = texts.join('\n\n')
    const bodyDigest = digestOf(body).slice(0, 32)
    remember(keyScopes, key, scope)

    const booked = await withLock(scope, async () => {
      const reread = await readFacts(scope)
      if (reread.ok !== true) return { ok: false, reason: reread.reason }
      const record = relayRecordsOf(reread.entries).get(key)
      if (record !== undefined) {
        if (textOf(record.bodyDigest) !== bodyDigest) {
          return { ok: false, reason: '同一个中继身份换了正文，拒绝' }
        }
        const state = textOf(record.state)
        if (ACCEPTED_STATES.has(state)) return { ok: true, duplicate: true, state }
        if (UNKNOWN_STATES.has(state)) {
          return { ok: false, unknown: true, reason: '这条消息的投递结果不明，先核对现场，不要补发' }
        }
        if (state === 'void') return { ok: false, reason: '这条消息已经作废，要用新的身份重新中继' }
      }
      // The booking itself has to be atomic in the host record: memory is never the authority.
      const reserved = await reserveOf(scope, key, { bodyDigest, operationId: textOf(confirmation.operationId) })
      if (reserved.ok !== true) return { ok: false, reason: reserved.reason }
      if (!reserved.reserved) {
        if (textOf(reserved.existing?.bodyDigest) !== bodyDigest) {
          return { ok: false, reason: '同一个中继身份换了正文，拒绝' }
        }
        return { ok: true, duplicate: true, state: record === undefined ? 'requested' : textOf(record.state) }
      }
      const written = await appendFact(scope, {
        kind: 'relay',
        key,
        action,
        sourceRootId,
        targetRootId,
        sourceMessageIds,
        bodyDigest,
        taskId: task?.taskId ?? '',
        attemptId: task?.attemptId ?? '',
        round: task?.round ?? null,
        confirmationKey: textOf(confirmation.confirmationKey),
        authorityVersion: confirmation.authorityVersion,
        authorizing: false,
        state: 'requested'
      })
      if (written.ok !== true) return { ok: false, reason: written.reason }
      return { ok: true, duplicate: false, state: 'requested' }
    })
    if (booked.ok !== true) return refuse(booked.reason, { unknown: booked.unknown === true, key })
    if (booked.duplicate === true) return { ok: true, delivered: false, duplicate: true, key, state: booked.state }

    // The same gate, at the moment the message really goes out.
    const gate = await effectiveGate(scope, {
      operationId: textOf(confirmation.operationId),
      kind: 'start-confirmation',
      callerId: technicalRootId,
      confirmationKey: textOf(confirmation.confirmationKey)
    })
    if (gate.ok !== true) {
      await withLock(scope, () => appendFact(scope, { kind: 'relay', key, state: 'void', reason: gate.reason }))
      return refuse(gate.reason, { key })
    }

    // The last synchronous gate before the message wakes the target root: a module with a stopping or
    // suspended Slice takes no relay at all. A missing or unreadable answer is a refusal, never a pass.
    if (typeof suspensionFacts === 'function') {
      let seen = null
      try {
        seen = await suspensionFacts(scope)
      } catch (error) {
        seen = { blocked: true, problem: `读不到挂起停写状态（${reasonOf(error)}）` }
      }
      if (!isPlainObject(seen) || seen.blocked !== false) {
        const problem = isPlainObject(seen) && textOf(seen.problem) !== ''
          ? textOf(seen.problem)
          : '模块处于挂起或停写待核状态：这条消息不投递、不唤醒'
        await withLock(scope, () => appendFact(scope, { kind: 'relay', key, state: 'void', reason: problem }))
        return refuse(problem, { key })
      }
    }

    const delivered = await callPort(sessions, 'deliver', [{
      id: targetRootId,
      message: { senderSessionId: sourceRootId, text: `[relay:${key}]\n${body}`, key },
      wake: route.wake
    }])
    const messageId = textOf(delivered.messageId)
    const settled = await withLock(scope, async () => {
      const reread = await readFacts(scope)
      const record = reread.ok === true ? relayRecordsOf(reread.entries).get(key) : undefined
      const known = record === undefined ? 'requested' : textOf(record.state)
      const state = delivered.ok === true
        ? (rankOf(known) > rankOf('delivered') ? known : 'delivered')
        : (delivered.accepted === false ? 'refused' : 'unknown')
      const written = await appendFact(scope, relayFact(record ?? { key }, { state, messageId }))
      return written.ok === true ? { ok: true, state } : { ok: false, reason: written.reason }
    })
    if (messageId !== '') {
      remember(messageScopes, messageId, scope)
    }
    if (settled.ok !== true) return refuse(settled.reason, { key })
    if (delivered.ok !== true) {
      if (delivered.accepted === false) return refuse(`宿主没有收下这条消息（${textOf(delivered.problem) || '未知原因'}）`, { key })
      return refuse('投递结果不明；保留现场，不要补发', { unknown: true, key })
    }
    return { ok: true, delivered: true, key, messageId, state: settled.state }
  }

  /** A bounded wait that a dispose ends at once, so no re-check outlives the coordinator. */
  const sleep = (ms) => new Promise((resolve) => {
    if (ms <= 0) {
      resolve(disposed === false)
      return
    }
    const entry = { timer: null, resolve }
    entry.timer = setTimeout(() => {
      timers.delete(entry)
      resolve(disposed === false)
    }, ms)
    timers.add(entry)
  })

  /** Match one observation against the record it was booked as: target, sender, payload and identity. */
  const attributeOf = async (scope, key, { agentId, message }) => {
    const current = await readFacts(scope)
    if (current.ok !== true) return { ok: false, reason: current.reason }
    const entries = current.entries
    const record = key === '' ? null : relayRecordsOf(entries).get(key) ?? null
    if (record === null) return { ok: false, reason: '这次收件箱事件对不上任何已登记的中继记录' }
    const source = isPlainObject(message.source) ? message.source : null
    if (textOf(record.targetRootId) !== agentId) return { ok: false, reason: '这条消息不是发给这个会话的' }
    if (!isRelaySource(source) || textOf(source.senderSessionId) !== textOf(record.sourceRootId)) {
      return { ok: false, reason: '这条消息的来源不是这对根之间的宿主中继，不采信' }
    }
    if (digestOf(bodyOfMessage(message)).slice(0, 32) !== textOf(record.bodyDigest)) {
      return { ok: false, reason: '这条消息的正文和已登记的不一样，不采信' }
    }
    const knownId = textOf(record.messageId)
    if (knownId !== '' && knownId !== textOf(message.id)) {
      return { ok: false, reason: '这条消息的标识和已登记的不一样，不采信' }
    }
    return { ok: true, record, entries }
  }

  /**
   * The one verification a claim passes, whether the durable commit is already there or lands a
   * little later. The observation is matched against the record it was booked as, and the pair is
   * judged under that record's own confirmation and version, never under whatever confirmation is
   * newest. A durable log entry only proves the message was committed; it never proves the business
   * applied it.
   */
  const claimVerdictOf = async (scope, key, observation) => {
    if (disposed) return { ok: false, reason: '协调器已经释放' }
    const attributed = await attributeOf(scope, key, observation)
    if (attributed.ok !== true) return attributed
    const { record, entries } = attributed
    const recordKey = textOf(record.key)
    const state = textOf(record.state)
    if (state === 'committed' || state === 'void' || state === 'requested'
      || state === 'unknown' || state === 'refused') {
      return { ok: true, key: recordKey, state, settled: true }
    }
    const problems = []
    const authorization = await authorizationOf(scope)
    if (authorization.ok !== true) problems.push(authorization.reason)
    else {
      if (authorization.state !== 'granted') problems.push('项目授权已经不在活动状态')
      if (authorization.version !== record.authorityVersion) problems.push('项目授权已经换过版本')
    }
    if (closedOf(entries)) problems.push('这一片已经撤权或关闭')
    const active = confirmationOf(entries)
    if (active === null || textOf(active.confirmationKey) !== textOf(record.confirmationKey)) {
      problems.push('这一片已经换过确认，这条消息属于旧版本')
    }
    const taskId = textOf(record.taskId)
    const round = Number.isInteger(record.round) ? record.round : null
    if (taskId !== '' && round !== null) {
      for (const entry of allOf(entries, 'relay')) {
        if (textOf(entry.key) === recordKey) continue
        if (textOf(entry.taskId) !== taskId) continue
        if (Number.isInteger(entry.round) && entry.round > round) {
          problems.push('这一轮之后已经登记了更新的轮次')
          break
        }
      }
    }
    if (problems.length > 0) return { ok: true, key: recordKey, record, state: 'void', problems }
    const observed = await callPort(sessions, 'observeMessage', [
      { id: observation.agentId, messageId: textOf(observation.message.id) }
    ])
    return {
      ok: true,
      key: recordKey,
      record,
      committed: observed.ok === true && isPlainObject(observed.message)
    }
  }

  /** One claim step: the shared verification, then the fact it allows. */
  const settleClaimOnce = async (scope, key, observation) => {
    const verdict = await claimVerdictOf(scope, key, observation)
    if (verdict.ok !== true) return verdict
    if (verdict.settled === true) return { ok: true, key: verdict.key, state: verdict.state }
    if (verdict.problems !== undefined) {
      const written = await appendFact(scope, relayFact(verdict.record, {
        state: 'void',
        reason: verdict.problems.join('；')
      }))
      return written.ok === true
        ? { ok: true, key: verdict.key, state: 'void' }
        : { ok: false, reason: written.reason }
    }
    const next = verdict.committed === true ? 'committed' : 'claimed'
    const written = await appendFact(scope, relayFact(verdict.record, {
      state: next,
      reason: verdict.committed === true ? '' : '这条消息还没有进入目标的持久日志'
    }))
    if (written.ok !== true) return { ok: false, reason: written.reason }
    return { ok: true, key: verdict.key, state: next }
  }

  /** One host inbox observation: it only counts when target, sender, id and payload all match. */
  const relayInbox = async (event) => {
    const phase = textOf(event.phase)
    if (phase !== 'inserted' && phase !== 'claimed' && phase !== 'discarded') {
      return refuse('这次收件箱事件的阶段无法识别')
    }
    const agentId = textOf(event.agentId)
    const message = isPlainObject(event.message) ? event.message : null
    if (agentId === '' || message === null || textOf(message.id) === '') {
      return refuse('这次收件箱事件没有给出目标会话和消息')
    }
    // Attribution is by an exact bound identity only: an unrelated message never scans anything.
    const key = relayKeyOfMessage(message)
    const scope = messageScopes.get(textOf(message.id)) ?? keyScopes.get(key)
    if (scope === undefined) return refuse('这次收件箱事件对不上任何已登记的中继身份')
    const observation = { agentId, message }

    if (phase !== 'claimed') {
      const answered = await withLock(scope, async () => {
        const attributed = await attributeOf(scope, key, observation)
        if (attributed.ok !== true) return attributed
        const record = attributed.record
        const state = textOf(record.state)
        if (phase === 'inserted') {
          if (!PENDING_STATES.has(state) || state === 'enqueued') {
            return { ok: true, key: textOf(record.key), state }
          }
          const written = await appendFact(scope, relayFact(record, { state: 'enqueued' }))
          return written.ok === true
            ? { ok: true, key: textOf(record.key), state: 'enqueued' }
            : { ok: false, reason: written.reason }
        }
        if (!PENDING_STATES.has(state)) return { ok: true, key: textOf(record.key), state }
        const written = await appendFact(scope, relayFact(record, {
          state: 'void',
          reason: '宿主收件箱丢弃了这条消息'
        }))
        return written.ok === true
          ? { ok: true, key: textOf(record.key), state: 'void' }
          : { ok: false, reason: written.reason }
      })
      if (answered.ok !== true) return refuse(answered.reason)
      return { ok: true, key: answered.key, state: answered.state }
    }

    // A claim is checked immediately and again, within a small bound, while the durable commit it
    // precedes may still land. Both passes run the same verification.
    let last = { ok: true, key: '', state: 'claimed' }
    for (const wait of CLAIM_RECHECK_MS) {
      if (!(await sleep(wait))) break
      const answered = await withLock(scope, () => settleClaimOnce(scope, key, observation))
      if (answered.ok !== true) return refuse(answered.reason)
      last = answered
      if (answered.state !== 'claimed') break
    }
    return { ok: true, key: last.key, state: last.state }
  }


  /** Read-only reconciliation after a disconnect or a restart: unknown stays unknown. */
  const reconcile = async (value) => {
    if (disposed) return refuse('协调器已经释放')
    const scope = scopeOf(value)
    if (scope === null) return refuse('这次核对没有给出模块和代次')
    const current = await readFacts(scope)
    if (current.ok !== true) return refuse(current.reason)
    const entries = current.entries
    const technicalRootId = technicalRootOf(entries)
    const executionRootId = executionRootOf(entries)
    const unknown = []

    const technicalLive = technicalRootId === '' ? { ok: false } : await callPort(sessions, 'live', [technicalRootId])
    if (technicalRootId !== '' && technicalLive.ok !== true) {
      unknown.push({ kind: 'root', rootId: technicalRootId, reason: '技术根现在不在线，现场未知' })
    }
    const executionLive = executionRootId === '' ? { ok: false } : await callPort(sessions, 'live', [executionRootId])
    if (executionRootId !== '' && executionLive.ok !== true) {
      unknown.push({ kind: 'root', rootId: executionRootId, reason: '执行根现在不在线，现场未知' })
    }
    const attempted = latestOf(entries, 'root-create-attempt')
    if (executionRootId === '' && attempted !== null
      && latestOf(entries, 'root-create-failed') === null && latestOf(entries, 'root-unknown') === null) {
      unknown.push({ kind: 'root', rootId: textOf(attempted.reservedRootId), reason: '执行根的创建结果不明' })
    }

    const relays = []
    for (const record of relayRecordsOf(entries).values()) {
      const state = textOf(record.state)
      const key = textOf(record.key)
      const messageId = textOf(record.messageId)
      let accepted = null
      if (messageId !== '' && (state === 'delivered' || state === 'enqueued')) {
        const observed = await callPort(sessions, 'observeMessage', [{ id: textOf(record.targetRootId), messageId }])
        if (observed.ok !== true) {
          unknown.push({ kind: 'relay', key, reason: `读不到这条消息的宿主记录（${textOf(observed.problem) || '未知原因'}）` })
        } else {
          accepted = isPlainObject(observed.message)
        }
      }
      if (state === 'requested' || state === 'unknown') {
        unknown.push({ kind: 'relay', key, reason: '这条消息的投递结果不明，不补发' })
      }
      relays.push({ key, action: textOf(record.action), state, accepted })
    }

    return {
      ok: true,
      scope,
      technical: { rootId: technicalRootId, live: technicalLive.ok === true },
      execution: { rootId: executionRootId, created: executionRootId !== '', live: executionLive.ok === true },
      relays,
      unknown
    }
  }

  /** Release the host subscription and stop accepting work. */
  const dispose = () => {
    if (disposed) return { ok: true }
    disposed = true
    // No re-check may outlive the coordinator: end every pending wait and let its caller see it.
    for (const entry of timers) {
      clearTimeout(entry.timer)
      entry.resolve(false)
    }
    timers.clear()
    if (subscription !== null) {
      try {
        subscription()
      } catch {
        /* releasing a listener must not fail the rest of the teardown */
      }
      subscription = null
    }
    inFlight.clear()
    keyScopes.clear()
    messageScopes.clear()
    return { ok: true }
  }

  return { upgrade, confirm, openExecution, relay, reconcile, dispose }
}
