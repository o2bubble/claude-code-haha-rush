// ── `fable` 模型别名 ──
//
// ticket 02: Agent 工具与模型系统支持 `fable` 别名。
// 这里只盯着对外行为：alias 解析（默认 env 与未设置 env 两种情况）、
// `[1m]` 后缀保留、以及 AgentTool inputSchema 接受 `model: 'fable'`。
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  getDefaultFableModel,
  getMarketingNameForModel,
  parseUserSpecifiedModel,
} from './model.js'
import { AgentTool } from '../../tools/AgentTool/AgentTool.js'

const SAVED: Record<string, string | undefined> = {}
const KEYS = [
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'CLAUDE_CODE_DISABLE_1M_CONTEXT',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
]

beforeEach(() => {
  for (const k of KEYS) SAVED[k] = process.env[k]
  for (const k of KEYS) delete process.env[k]
})

afterEach(() => {
  for (const k of KEYS) {
    if (SAVED[k] === undefined) delete process.env[k]
    else process.env[k] = SAVED[k]
  }
})

describe('fable alias', () => {
  test('parseUserSpecifiedModel("fable") resolves to default fable id without env', () => {
    expect(parseUserSpecifiedModel('fable')).toBe('claude-fable-5-1')
  })

  test('parseUserSpecifiedModel("fable") honors ANTHROPIC_DEFAULT_FABLE_MODEL', () => {
    process.env.ANTHROPIC_DEFAULT_FABLE_MODEL = 'custom-fable-model'
    expect(getDefaultFableModel()).toBe('custom-fable-model')
    expect(parseUserSpecifiedModel('fable')).toBe('custom-fable-model')
  })

  test('parseUserSpecifiedModel("fable[1m]") keeps the [1m] suffix', () => {
    process.env.ANTHROPIC_DEFAULT_FABLE_MODEL = 'custom-fable-model'
    expect(parseUserSpecifiedModel('fable[1m]')).toBe('custom-fable-model[1m]')
  })

  test('parseUserSpecifiedModel("FABLE") is case-insensitive', () => {
    process.env.ANTHROPIC_DEFAULT_FABLE_MODEL = 'custom-fable-model'
    expect(parseUserSpecifiedModel('FABLE')).toBe('custom-fable-model')
  })

  test('getMarketingNameForModel recognizes fable ids', () => {
    expect(getMarketingNameForModel('claude-fable-5-1')).toBe('Fable 5.1')
    expect(getMarketingNameForModel('claude-fable-5-1[1m]')).toBe(
      'Fable 5.1 (with 1M context)',
    )
  })

  test('AgentTool inputSchema accepts model: "fable"', () => {
    const schema = AgentTool.inputSchema
    expect(schema.safeParse({ description: 'd', prompt: 'p', model: 'fable' }).success).toBe(
      true,
    )
    expect(
      schema.safeParse({ description: 'd', prompt: 'p', model: 'sonnet' }).success,
    ).toBe(true)
    expect(
      schema.safeParse({ description: 'd', prompt: 'p', model: 'bogus' }).success,
    ).toBe(false)
  })
})