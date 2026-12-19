import { z } from 'zod/v4'
import { buildTool, type ToolDef } from '../../Tool.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { REPORT_FINDINGS_TOOL_NAME } from './constants.js'
import { DESCRIPTION } from './prompt.js'

const FindingSchema = z.object({
  file: z.string().describe('Repo-relative path of the file the finding is in'),
  line: z
    .number()
    .int()
    .optional()
    .describe('1-indexed line the finding anchors to'),
  summary: z.string().describe('One-sentence statement of the defect'),
  short_summary: z
    .string()
    .max(60)
    .optional()
    .describe(
      'Compressed label for compact UI (≤60 chars): the claim alone, no rationale or consequence clause',
    ),
  failure_scenario: z
    .string()
    .describe('Concrete inputs/state → wrong output/crash'),
  category: z
    .string()
    .max(40)
    .optional()
    .describe(
      'Short kebab-case slug of the finding type, e.g. "correctness", "simplification", "efficiency", "test-coverage"',
    ),
  severity: z
    .enum(['important', 'pre_existing', 'nit'])
    .optional()
    .describe(
      'Set when the review instructions ask for it. important: a bug the change adds or makes worse; pre_existing: a bug that was there before the change; nit: a minor issue',
    ),
  branch: z
    .string()
    .optional()
    .describe(
      'Branch the finding belongs to (when reviewing a stack of branches). Set when the review instructions ask for it',
    ),
  verdict: z
    .enum(['CONFIRMED', 'PLAUSIBLE'])
    .optional()
    .describe('Set when a verify pass ran; absent on inline-only reviews'),
  outcome: z
    .enum(['fixed', 'skipped', 'no_change_needed'])
    .optional()
    .describe(
      'Set ONLY when re-reporting after applying fixes: what happened to this finding',
    ),
})

const inputSchema = lazySchema(() =>
  z.object({
    level: z
      .enum(['low', 'medium', 'high', 'xhigh', 'max'])
      .optional()
      .describe('Effort level the review ran at'),
    findings: z
      .array(FindingSchema)
      .max(32)
      .describe('Verified findings, most-severe first; empty if none survived'),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

export const ReportFindingsTool = buildTool({
  name: REPORT_FINDINGS_TOOL_NAME,
  searchHint: 'report structured code-review findings',
  maxResultSizeChars: 100_000,

  userFacingName() {
    return 'ReportFindings'
  },

  get inputSchema(): InputSchema {
    return inputSchema()
  },

  isEnabled() {
    return true
  },

  isReadOnly() {
    return true
  },

  shouldDefer: false,

  async description() {
    return DESCRIPTION
  },

  async prompt() {
    // 与官方 2.1.316 一致：发 DESCRIPTION，而不是原来那份更长的 PROMPT。
    // 原来那份把每个字段的说明又抄了一遍 —— input_schema 里每个字段都已经
    // 有 describe()，属于纯冗余；而且它缺了官方最重要的一句保护：
    // "Use this only when the active code-review instructions tell you to..."
    // （没有这句，模型可能在任意对话里拿它输出「发现」）
    return DESCRIPTION
  },

  toAutoClassifierInput(input) {
    return `${input.findings.length} finding(s)${input.level ? ` (${input.level})` : ''}`
  },

  renderToolUseMessage() {
    return null
  },

  async call(input) {
    const { findings, level } = input

    return {
      data: {
        level: level ?? null,
        count: findings.length,
        findings,
      },
    }
  },

  mapToolResultToToolResultBlockParam(data, toolUseID) {
    const { level, count, findings } = data as {
      level: string | null
      count: number
      findings: Array<{
        summary: string
        file: string
        line?: number
        severity?: 'important' | 'pre_existing' | 'nit'
      }>
    }

    const lines = [
      count === 0
        ? 'No findings reported — review passed clean.'
        : `${count} finding(s) reported${level ? ` (effort: ${level})` : ''}:`,
    ]

    for (const f of findings) {
      const loc = f.file + (f.line ? `:${f.line}` : '')
      const prefix = f.severity ? `[${f.severity}] ` : ''
      lines.push(`  ${prefix}[${loc}] ${f.summary}`)
    }

    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: lines.join('\n'),
    }
  },
} satisfies ToolDef<InputSchema, { level: string | null; count: number; findings: Array<unknown> }>)
