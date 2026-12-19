// ReportFindings 输入 schema 的可选字段（short_summary / severity / branch）。
//
// 2026-12-19 同步官方 2.1.353：FindingSchema 补三个可选字段。这里只测
// inputSchema 的解析行为 —— 新字段被接受并保留；旧输入（不带新字段）仍合法；
// severity 只接受三个枚举值。不触碰 call/render（需要 AppState 或与本 ticket 无关）。

import { describe, expect, it } from 'bun:test'
import { ReportFindingsTool } from './ReportFindingsTool.js'

const schema = ReportFindingsTool.inputSchema

const BASE_FINDING = {
  file: 'src/foo.ts',
  line: 12,
  summary: 'Schema has the wrong key',
  failure_scenario: 'input {a:1} -> parse rejects it',
}

describe('ReportFindings inputSchema', () => {
  it('accepts short_summary / severity / branch and keeps them in parsed output', () => {
    const parsed = schema.parse({
      level: 'medium',
      findings: [
        {
          ...BASE_FINDING,
          short_summary: 'wrong schema key',
          severity: 'important',
          branch: 'feature/stack-1',
        },
      ],
    })

    expect(parsed.findings).toHaveLength(1)
    const f = parsed.findings[0]!
    expect(f.short_summary).toBe('wrong schema key')
    expect(f.severity).toBe('important')
    expect(f.branch).toBe('feature/stack-1')
    // 原有字段不受影响
    expect(f.file).toBe('src/foo.ts')
    expect(f.line).toBe(12)
    expect(f.summary).toBe('Schema has the wrong key')
    expect(f.failure_scenario).toBe('input {a:1} -> parse rejects it')
  })

  it('still parses input without the new optional fields', () => {
    const parsed = schema.parse({ findings: [BASE_FINDING] })

    expect(parsed.findings).toHaveLength(1)
    const f = parsed.findings[0]!
    expect(f.short_summary).toBeUndefined()
    expect(f.severity).toBeUndefined()
    expect(f.branch).toBeUndefined()
    expect(f.summary).toBe('Schema has the wrong key')
  })

  it('rejects an invalid severity value', () => {
    const result = schema.safeParse({
      findings: [{ ...BASE_FINDING, severity: 'blocker' }],
    })

    expect(result.success).toBe(false)
  })

  it('accepts each valid severity enum value', () => {
    for (const severity of ['important', 'pre_existing', 'nit'] as const) {
      const result = schema.safeParse({
        findings: [{ ...BASE_FINDING, severity }],
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.findings[0]!.severity).toBe(severity)
      }
    }
  })
})