/**
 * Mode-aware design briefs and the verification-cost rules every task book shares.
 *
 * One strong-model dispatch decides how much pipeline the Slice needs: A2 is a compact design JSON
 * without a prose document, B is the standard design document plus JSON, and C only proposes the
 * pending outline. Auto is the single-pass decision that picks one of the three. The field lists and
 * the external result schema live here so the built-in book, the external book and the host's result
 * check ask for exactly the same bytes.
 */

/** Modes that dispatch a Designer and carry a design result. */
export const DESIGN_MODES = Object.freeze(['auto', 'A2', 'B', 'C'])

/** Modes that mean "a workflow was chosen for this module", including the no-Designer mode. */
export const MANAGEMENT_MODES = Object.freeze(['auto', 'A1', 'A2', 'B', 'C'])

/** Fields of a compact A2 design; no prose document, no split, no numbered requirements. */
export const COMPACT_DESIGN_REQUIRED = Object.freeze(['scope', 'guidance', 'risks', 'verification'])
export const COMPACT_DESIGN_OPTIONAL = Object.freeze([
  'focus', 'focusReason', 'risk', 'reviewTier', 'questions'
])

/** Fields of the standard B design, the same shape the old per-Slice design always had. */
export const STANDARD_DESIGN_REQUIRED = Object.freeze([
  'focus', 'focusReason', 'risk', 'split', 'scope', 'risks', 'verification'
])
export const STANDARD_DESIGN_OPTIONAL = Object.freeze(['questions', 'reviewTier', 'requirements'])

/** Fields of one outline Slice proposed in C mode; the stored shape is checked by `outline-ingest`. */
export const OUTLINE_SLICE_REQUIRED = Object.freeze([
  'id', 'title', 'delivers', 'acceptance', 'size', 'focus'
])
export const OUTLINE_SLICE_OPTIONAL = Object.freeze(['dependsOn', 'workspace', 'doneOutside'])

/** Review tiers an external design may name, in the order a task book lists them. */
const REVIEW_TIERS = ['high', 'standard', 'light']
/** Focus keys a design may name, in the order the guidance lists them. */
const FOCUS_KEYS = ['engine-runtime', 'editor-tool', 'verify-tool', 'shader', 'plugin-dev']
/** Risk levels a design may name. */
const RISK_LEVELS = ['low', 'medium', 'high']
/** Slice sizes an outline may name. */
const SLICE_SIZES = ['small', 'medium', 'large']

const COMPACT_BRIEF = Object.freeze({
  mode: 'A2',
  label: 'A2 精简设计',
  kind: 'compact',
  designFile: 'design.json',
  outlineFile: null,
  mdRule: 'none',
  requiresMd: false,
  workflowDecision: false,
  required: COMPACT_DESIGN_REQUIRED,
  optional: COMPACT_DESIGN_OPTIONAL
})

const STANDARD_BRIEF = Object.freeze({
  mode: 'B',
  label: 'B 标准设计',
  kind: 'standard',
  designFile: 'design.json',
  outlineFile: null,
  mdRule: 'required',
  requiresMd: true,
  workflowDecision: false,
  required: STANDARD_DESIGN_REQUIRED,
  optional: STANDARD_DESIGN_OPTIONAL
})

const OUTLINE_BRIEF = Object.freeze({
  mode: 'C',
  label: 'C 阶段大纲',
  kind: 'outline',
  designFile: null,
  outlineFile: 'outline.json',
  mdRule: 'none',
  requiresMd: false,
  workflowDecision: true,
  required: Object.freeze(['workflow', 'slices']),
  optional: Object.freeze([])
})

const AUTO_BRIEF = Object.freeze({
  mode: 'auto',
  label: 'Auto 单次分流',
  kind: 'decision',
  designFile: 'design.json',
  outlineFile: 'outline.json',
  mdRule: 'by-workflow',
  requiresMd: false,
  workflowDecision: true,
  required: Object.freeze(['workflow']),
  optional: Object.freeze([...COMPACT_DESIGN_REQUIRED, ...COMPACT_DESIGN_OPTIONAL, ...STANDARD_DESIGN_REQUIRED])
})

const BRIEF_BY_MODE = Object.freeze({
  A2: COMPACT_BRIEF,
  B: STANDARD_BRIEF,
  C: OUTLINE_BRIEF,
  auto: AUTO_BRIEF
})

/**
 * The design mode a stored workflow value names.
 * @param value - `module.workflow`, `slice.workflow` or a dispatch argument
 * @returns one of `DESIGN_MODES`, or '' when the value names no design-dispatching mode
 */
export function designModeOf(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return DESIGN_MODES.includes(text) ? text : ''
}

/**
 * Whether a workflow value belongs to the mode-aware pipeline at all. `A1` is included because the
 * implementation, fix and review books still have to follow the managed verification rules there,
 * even though A1 never dispatches a Designer.
 * @param value - a stored workflow value or a dispatch argument
 * @returns true when the value names a managed workflow
 */
export function managedWorkflowOf(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return MANAGEMENT_MODES.includes(text)
}

/**
 * The brief of one design mode: what the Designer hands back, which file carries it and whether a
 * prose design document is required. Unknown and missing values return null, which keeps the legacy
 * per-Slice design book byte-for-byte unchanged.
 * @param value - the mode name
 * @returns the frozen brief, or null for the legacy book and for `A1`
 */
export function designBriefOf(value) {
  const mode = designModeOf(value)
  return mode === '' ? null : BRIEF_BY_MODE[mode]
}

/**
 * The field list of one brief as one readable sentence.
 * @param brief - a `designBriefOf` result
 * @returns a Chinese sentence naming the required fields
 */
export function requiredFieldText(brief) {
  const fields = Array.isArray(brief?.required) ? brief.required : []
  return fields.map((field) => `\`${field}\``).join('、')
}

/**
 * Verification-cost rules shared by the built-in and the external books. The user pays for every
 * command and every test file, so each scene gets the rule it needs and nothing more: the Designer
 * only plans the smallest verification, the Tasker and fix rounds keep temporary checks out of the
 * delivery, and the Reviewer treats test scaffolding as a possible over-fix instead of a duty.
 * @param options - `{ scene }`: `designer`, `tasker`, `fix` or `reviewer`
 * @returns Markdown bullet lines
 */
export function verificationCostLines({ scene = 'tasker' } = {}) {
  if (scene === 'designer') {
    return [
      '- 验证只列必要的：`verification.commands` 写这个 Slice 真正需要的最小命令，默认不写全量测试；能按路径过滤的写清 `paths`。',
      '- 不要为了验证去要求新增测试脚手架、mock 框架、依赖或构建/CI 改动：这些只有在它们是产品的一部分时才进 `scope`。',
      '- 用户跳过阶段时不补验证命令：跳过不等于通过，插件会按授权范围自己取证。'
    ]
  }
  if (scene === 'fix') {
    return [
      '- 验证成本：只改问题指向的行为，不顺手补测试脚手架，也不为显得认真扩大改动。',
      '- 证明修复可以用临时验证（内联 node 命令或 `test/tmp-*.test.js`），交付前删掉；现有测试完全覆盖不到才留 1 条最小回归。',
      '- 只跑相关命令，不跑全量测试；selfCheck 只写实际跑过的命令和结果。'
    ]
  }
  if (scene === 'reviewer') {
    return [
      '- 临时验证脚手架（`test/tmp-*`、一次性内联脚本、只为跑一次的 mock）不是产品交付：发现残留按 `over-fix` 报。',
      '- 不要仅因为这次没新增测试就判问题：产品代码和覆盖不到时的 1 条最小回归才是交付物，过度测试本身也是问题。'
    ]
  }
  return [
    '- 交付只放产品代码和产品必需的测试；临时验证不算交付：用内联 node 命令或 `test/tmp-<你的名字>-*.test.js`，交付前删掉。',
    '- 现有测试完全覆盖不到这次改动时，最多补 1 条最小回归；不要为边界情况加脚手架、快照、mock 框架或新依赖。',
    '- 只跑本模块相关的命令，默认不跑全量测试；selfCheck 写实际跑的命令和输出，没跑就如实写没跑。',
    '- 不要为了让检查通过去改构建、CI 或测试配置，除非它们就是这次的产品改动。'
  ]
}

/** The `requirements` schema shared by the standard and the compact external designs. */
function requirementsSchema() {
  const strings = { type: 'array', items: { type: 'string' } }
  return {
    type: 'array',
    description: '可选：按场景触发的契约级硬要求，1–8 项；常规或轻量 Slice 整条省略',
    items: {
      type: 'object',
      additionalProperties: true,
      required: ['id', 'when', 'expected'],
      properties: {
        id: { type: 'string', description: 'REQ-1 到 REQ-8 之间的编号' },
        when: { type: 'string', description: '什么输入、状态或操作顺序' },
        expected: { type: 'string', description: '那时应该看到的结果' },
        never: { type: 'string', description: '不能出现的结果' },
        frozen: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '不能动的文件或行为' },
        part: { type: 'integer', description: '设计分多段时这条要求属于第几段' }
      }
    }
  }
}

/** The `design` object of the standard B design, stated as a schema. */
function standardDesignSchema() {
  const strings = { type: 'array', items: { type: 'string' } }
  return {
    type: 'object',
    additionalProperties: true,
    required: ['focus', 'focusReason', 'risk', 'split', 'scope', 'risks', 'verification'],
    properties: {
      focus: {
        type: 'string',
        enum: FOCUS_KEYS,
        description: '这次设计选中的侧重键'
      },
      focusReason: { type: 'string', description: '为什么选这个侧重' },
      risk: { type: 'string', enum: RISK_LEVELS },
      split: {
        type: 'object',
        additionalProperties: false,
        required: ['needed', 'parts'],
        properties: {
          needed: { type: 'boolean', description: '要拆成独立记录的子 Slice 时才是 true' },
          parts: { ...strings, description: '要分段做时每段一句话；不分段就留空数组' }
        }
      },
      reviewTier: {
        type: 'string',
        enum: REVIEW_TIERS,
        description: '按任务书第 8 节的判据定档；实测改动触及公开接口、头文件或共享布局时只升不降'
      },
      scope: { ...strings, description: '工作区相对路径，不能为空，不能有 ..' },
      risks: { ...strings, description: '每条写成审查时要回答的问题，不能为空' },
      verification: {
        type: 'object',
        additionalProperties: false,
        required: ['commands', 'manual'],
        properties: { commands: strings, manual: strings }
      },
      questions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          required: ['text'],
          properties: { text: { type: 'string' }, suggestion: { type: 'string' } }
        }
      },
      requirements: requirementsSchema()
    }
  }
}

/** The `design` object of the compact A2 design, stated as a schema. */
function compactDesignSchema() {
  const strings = { type: 'array', items: { type: 'string' } }
  return {
    type: 'object',
    additionalProperties: true,
    required: ['scope', 'guidance', 'risks', 'verification'],
    properties: {
      scope: { ...strings, description: '工作区相对路径，不能为空，不能有 ..' },
      guidance: {
        type: 'string',
        description: '一段落地指导：先改哪里、边界是什么、最容易出错的地方；不要写伪代码'
      },
      risks: { ...strings, description: '每条写成审查时要回答的问题，不能为空' },
      verification: {
        type: 'object',
        additionalProperties: false,
        required: ['commands', 'manual'],
        properties: { commands: strings, manual: strings }
      },
      focus: { type: 'string', enum: FOCUS_KEYS, description: '可选：这次设计选中的侧重键' },
      focusReason: { type: 'string', description: '可选：为什么选这个侧重' },
      risk: { type: 'string', enum: RISK_LEVELS, description: '可选：改动后果风险' },
      reviewTier: {
        type: 'string',
        enum: REVIEW_TIERS,
        description: '可选：审查投入档位，按真实风险选，触及公开接口时只升不降'
      }
    }
  }
}

/** One outline Slice as the external C result carries it. */
function outlineSliceSchema() {
  return {
    type: 'object',
    additionalProperties: true,
    required: [...OUTLINE_SLICE_REQUIRED],
    properties: {
      id: { type: 'string', description: 'S01、S02……按顺序连续编号' },
      title: { type: 'string', description: '一句话说清这一片交付什么' },
      delivers: { type: 'string', description: '这一片交付什么' },
      acceptance: {
        type: 'array',
        minItems: 1,
        items: { type: 'string' },
        description: '验收方法，每一项都能判定真假'
      },
      size: { type: 'string', enum: SLICE_SIZES },
      focus: { type: 'string', enum: FOCUS_KEYS },
      dependsOn: { type: 'array', items: { type: 'string' }, description: '只能依赖前面的切片' },
      workspace: { type: 'string', description: '模块有多个工作区时必填' },
      doneOutside: { type: 'string', description: '已经在大纲外做完的片写一句说明' }
    }
  }
}

/** The wrapper a C mode result uses: `{ design: { workflow: 'C', slices } }`. */
function outlineWrapperSchema() {
  return {
    type: 'object',
    additionalProperties: true,
    required: ['design'],
    properties: {
      design: {
        type: 'object',
        additionalProperties: true,
        required: ['workflow', 'slices'],
        properties: {
          workflow: { type: 'string', enum: ['C'] },
          slices: { type: 'array', minItems: 1, items: outlineSliceSchema() }
        }
      },
      designMd: { type: 'string', description: 'C 模式不需要设计稿正文；写了也不会被采用' }
    }
  }
}

/** The wrapper an A2 result uses: `{ design: { ...compact fields } }`, no prose document. */
function compactWrapperSchema() {
  return {
    type: 'object',
    additionalProperties: true,
    required: ['design'],
    properties: {
      design: compactDesignSchema(),
      designMd: { type: 'string', description: 'A2 可选；不写也算合格交付' }
    }
  }
}

/** The wrapper the single-pass Auto result uses: `{ design: { workflow, ... }, designMd? }`. */
function autoWrapperSchema() {
  return {
    type: 'object',
    additionalProperties: true,
    required: ['design'],
    properties: {
      design: {
        type: 'object',
        additionalProperties: true,
        required: ['workflow'],
        properties: {
          workflow: {
            type: 'string',
            enum: ['A2', 'B', 'C'],
            description: '这次单次分流选定的模式'
          }
        }
      },
      designMd: {
        type: 'string',
        description: 'workflow 是 B 时必填；A2 可省；C 不需要'
      }
    }
  }
}

/** The legacy designer result: a prose design document plus the standard design JSON. */
function standardWrapperSchema() {
  return {
    type: 'object',
    additionalProperties: true,
    required: ['designMd', 'design'],
    properties: {
      designMd: {
        type: 'string',
        description: '八个小节的 Markdown 正文，第 4 小节写架构边界、公开接口契约与性能/安全约束；不是文件路径'
      },
      design: standardDesignSchema()
    }
  }
}

/**
 * The output schema of an external Designer for one design mode. The dispatch hands exactly this
 * schema to the runner and refuses a call that passes something else, so a book and its schema can
 * never ask for different fields. An unknown or missing mode keeps the legacy schema.
 * @param modeValue - the mode the dispatch was started in
 * @returns a fresh JSON Schema object
 */
export function externalDesignResultSchema(modeValue) {
  const mode = designModeOf(modeValue)
  if (mode === 'A2') return compactWrapperSchema()
  if (mode === 'C') return outlineWrapperSchema()
  if (mode === 'auto') return autoWrapperSchema()
  return standardWrapperSchema()
}
