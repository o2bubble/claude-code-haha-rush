import { afterAll, describe, expect, it } from 'bun:test'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import {
  collectIdleNotifications,
  formatIdleNotice,
  reserveIdleSubscription,
  type IdleSubscription,
  type IdleWatchSnapshot,
} from '../../utils/sessionPeers.js'
import { SendMessageTool, validateNotifyWhenIdle } from './SendMessageTool.js'
import { getPrompt } from './prompt.js'

// ticket 05: SendMessage notify_when_idle
//
// 覆盖：
//   · schema 接受 notify_when_idle；message 可省略
//   · 校验：只有 main conversation + 只有 session-<pid> 目标
//   · 订阅一次性：目标 idle / 退出 / sessionId 变了才触发；busy 时继续等
//   · poll 投递后移除（不重复通知），投递失败保留

const sub = (over: Partial<IdleSubscription> = {}): IdleSubscription => ({
  requester: 'session-100',
  target: 200,
  targetSessionId: 'sess-target',
  createdAt: 1,
  ...over,
})

const snap = (over: Partial<IdleWatchSnapshot> = {}): IdleWatchSnapshot => ({
  pid: 200,
  status: 'busy',
  sessionId: 'sess-target',
  alive: true,
  ...over,
})

describe('inputSchema — notify_when_idle', () => {
  const schema = SendMessageTool.inputSchema as z.ZodTypeAny

  it('接受 notify_when_idle: true 且 message 可省略（纯订阅）', () => {
    const parsed = schema.safeParse({
      to: 'session-1234',
      notify_when_idle: true,
    })
    expect(parsed.success).toBe(true)
  })

  it('接受带消息的 notify_when_idle', () => {
    const parsed = schema.safeParse({
      to: 'session-1234',
      summary: 'do it',
      message: 'run the migration',
      notify_when_idle: true,
    })
    expect(parsed.success).toBe(true)
  })

  it('message 现在可选（是否允许由 validateInput 决定）', () => {
    const parsed = schema.safeParse({ to: 'researcher', summary: 'x' })
    expect(parsed.success).toBe(true)
  })
})

describe('validateNotifyWhenIdle', () => {
  it('notify_when_idle 为 false / 未传：不拦截', () => {
    expect(validateNotifyWhenIdle({ to: 'researcher' }, {})).toBeNull()
    expect(
      validateNotifyWhenIdle({ to: 'researcher', notify_when_idle: false }, {}),
    ).toBeNull()
  })

  it('main conversation + session-<pid> 目标：通过', () => {
    expect(
      validateNotifyWhenIdle({ to: 'session-1234', notify_when_idle: true }, {}),
    ).toBeNull()
  })

  it('subagent（context.agentId 存在）：拒绝，提示仅主对话可用', () => {
    const msg = validateNotifyWhenIdle(
      { to: 'session-1234', notify_when_idle: true },
      { agentId: 'agent-1' },
    )
    expect(msg).toContain('only available from the main conversation')
    expect(msg).toContain('subagent')
  })

  it('非 session-<pid> 目标：拒绝并说明仅支持同机会话', () => {
    for (const to of ['researcher', '*', 'uds:/tmp/x.sock', 'bridge:session_x']) {
      const msg = validateNotifyWhenIdle({ to, notify_when_idle: true }, {})
      expect(msg).not.toBeNull()
      expect(msg).toContain('session-<pid>')
    }
  })
})

describe('validateInput — message 必填规则', () => {
  const call = async (input: Record<string, unknown>) =>
    SendMessageTool.validateInput?.(input as never, {} as never)

  it('既没有 message 也没有 notify_when_idle: true → 拒绝', async () => {
    const r = await call({ to: 'researcher', summary: 'x' })
    expect(r?.result).toBe(false)
    expect(r?.message).toContain('message is required')
  })

  it('notify_when_idle: false 且无 message → 拒绝', async () => {
    const r = await call({ to: 'session-1234', notify_when_idle: false })
    expect(r?.result).toBe(false)
    expect(r?.message).toContain('message is required')
  })

  it('纯订阅 notify_when_idle: true 无 message → 通过', async () => {
    const r = await call({ to: 'session-1234', notify_when_idle: true })
    expect(r?.result).toBe(true)
  })

  it('subagent 调 notify_when_idle → 拒绝', async () => {
    const r = await SendMessageTool.validateInput?.(
      { to: 'session-1234', notify_when_idle: true } as never,
      { agentId: 'agent-1' } as never,
    )
    expect(r?.result).toBe(false)
    expect(r?.message).toContain('main conversation')
  })

  it('notify_when_idle 指向非 session 目标 → 拒绝', async () => {
    const r = await call({
      to: 'researcher',
      message: 'hi',
      summary: 'hi',
      notify_when_idle: true,
    })
    expect(r?.result).toBe(false)
    expect(r?.message).toContain('session-<pid>')
  })

  it('带 message 的 notify_when_idle 仍需 summary（与普通文本规则一致）', async () => {
    const r = await call({
      to: 'session-1234',
      message: 'hello',
      notify_when_idle: true,
    })
    expect(r?.result).toBe(false)
    expect(r?.message).toContain('summary is required')
  })
})

describe('collectIdleNotifications — 纯函数', () => {
  it('目标仍 busy → 继续等', () => {
    const { due, waiting } = collectIdleNotifications([sub()], [snap()])
    expect(due).toEqual([])
    expect(waiting).toHaveLength(1)
  })

  it('目标 waiting（等审批）→ 继续等', () => {
    const { due } = collectIdleNotifications(
      [sub()],
      [snap({ status: 'waiting' })],
    )
    expect(due).toEqual([])
  })

  it('目标 idle → 触发', () => {
    const { due, waiting } = collectIdleNotifications(
      [sub()],
      [snap({ status: 'idle' })],
    )
    expect(due).toHaveLength(1)
    expect(waiting).toEqual([])
  })

  it('目标不在 sessions（已退出/记录被清）→ 触发（or exits）', () => {
    const { due } = collectIdleNotifications([sub()], [])
    expect(due).toHaveLength(1)
  })

  it('目标记录还在但进程已死（alive=false）→ 触发', () => {
    const { due } = collectIdleNotifications(
      [sub()],
      [snap({ alive: false, status: 'idle' })],
    )
    expect(due).toHaveLength(1)
  })

  it('目标 sessionId 变了（pid 复用/换了会话）→ 视为退出，触发', () => {
    const { due } = collectIdleNotifications(
      [sub()],
      [snap({ sessionId: 'another-session', status: 'busy' })],
    )
    expect(due).toHaveLength(1)
  })

  it('多条订阅各自独立判定', () => {
    const a = sub({ target: 201, targetSessionId: 's201' })
    const b = sub({ target: 202, targetSessionId: 's202' })
    const { due, waiting } = collectIdleNotifications(
      [a, b],
      [
        snap({ pid: 201, sessionId: 's201', status: 'idle' }),
        snap({ pid: 202, sessionId: 's202', status: 'busy' }),
      ],
    )
    expect(due).toEqual([a])
    expect(waiting).toEqual([b])
  })
})

describe('formatIdleNotice', () => {
  it('idle / exited 两种措辞都带 [Cross-session idle notice] 前缀和目标地址', () => {
    expect(formatIdleNotice(sub(), 'idle')).toContain('[Cross-session idle notice]')
    expect(formatIdleNotice(sub(), 'idle')).toContain('session-200')
    expect(formatIdleNotice(sub(), 'idle')).toContain('idle')
    expect(formatIdleNotice(sub(), 'exited')).toContain('[Cross-session idle notice]')
    expect(formatIdleNotice(sub(), 'exited')).toContain('exited')
  })
})

describe('reserveIdleSubscription — 同目标只留一条', () => {
  // 用临时 HOME 做隔离：getClaudeConfigHomeDir 读 CLAUDE_CONFIG_DIR / HOME。
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
  const dir = join(
    tmpdir(),
    `cc-idle-watch-test-${process.pid}-${Math.random().toString(36).slice(2)}`,
  )
  process.env.CLAUDE_CONFIG_DIR = dir
  afterAll(() => {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    rmSync(dir, { recursive: true, force: true })
  })

  it('首次订阅写入；重复订阅返回 alreadySubscribed 且不重复', async () => {
    const owner = 424242
    const first = await reserveIdleSubscription(sub(), owner)
    expect(first).toEqual({ subscribed: true, alreadySubscribed: false })
    const second = await reserveIdleSubscription(sub(), owner)
    expect(second).toEqual({ subscribed: false, alreadySubscribed: true })
  })
})

describe('prompt.ts — 文档化 notify_when_idle', () => {
  it('提到 notify_when_idle、[Cross-session idle notice]、省略 message 做纯订阅', () => {
    const p = getPrompt()
    expect(p).toContain('notify_when_idle')
    expect(p).toContain('[Cross-session idle notice]')
    expect(p).toContain('Omit `message`')
    expect(p).toContain('main conversation only')
  })
})