// 派了后台代理以后，必须在**工具结果里**提醒主 agent 考虑派监工。
//
// 2026-11-27 用户反馈：「主 agent 下发子代理改代码的时候却没有提监工的事情，
// 好像根本不知道要下发」。查下来信息是全的 —— Agent 工具描述的 68% 处有
// 「Monitoring a background agent」，system-reminder 的 agent 列表里也有
// overseer 的 whenToUse。问题是**没人会在派发完成那一刻去读第 68%**。
//
// 所以把提醒挂到 async_launched 的结果里：那是主 agent 拿到 agentId 的同一步，
// 也是它必然会读的位置。

import { describe, expect, it } from 'bun:test'
import { AgentTool } from './AgentTool.js'
import { OVERSEER_AGENT_TYPE } from './constants.js'

function renderAsync(agentType: string | undefined): string {
  const r = AgentTool.mapToolResultToToolResultBlockParam(
    {
      status: 'async_launched',
      agentId: 'abc123',
      description: '改 X 的逻辑',
      prompt: 'do the work',
      outputFile: 'C:/tmp/abc123.output',
      canReadOutputFile: true,
      ...(agentType ? { agentType } : {}),
    } as never,
    'tool-1',
  )
  const blocks = Array.isArray(r.content) ? r.content : [r.content]
  return blocks
    .map(b => (typeof b === 'string' ? b : ((b as { text?: string }).text ?? '')))
    .join('\n')
}

describe('派发后台代理后的监工提醒', () => {
  it('普通后台代理 → 结果里带提醒，且给出 agentId 与探询模式的话术', () => {
    const text = renderAsync('general-purpose')
    expect(text).toContain('launch an `overseer` too')
    expect(text).toContain('abc123')                  // 能直接照抄的 agentId
    expect(text).toContain('ask the user foreground or background')
    expect(text).toContain('Skip it if this is a quick one-shot')
  })

  it('派的就是监工自己 → 不再提醒（否则监工会给自己的监工再派监工）', () => {
    const text = renderAsync(OVERSEER_AGENT_TYPE)
    expect(text).not.toContain('launch an `overseer` too')
  })

  it('同步完成的代理 → 不出现后台提醒（那时没有 agentId 可传）', () => {
    const r = AgentTool.mapToolResultToToolResultBlockParam(
      {
        status: 'completed',
        agentId: 'sync1',
        content: [{ type: 'text', text: 'done' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        agentType: 'general-purpose',
      } as never,
      'tool-2',
    )
    const blocks = Array.isArray(r.content) ? r.content : [r.content]
    const text = blocks
      .map(b => (typeof b === 'string' ? b : ((b as { text?: string }).text ?? '')))
      .join('\n')
    expect(text).not.toContain('launch an `overseer` too')
  })
})
