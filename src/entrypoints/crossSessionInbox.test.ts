import { describe, expect, it } from 'bun:test'
import {
  createCrossSessionInbox,
  crossSessionMessageKey,
  type CrossSessionMailboxMessage,
} from './crossSessionInbox.js'

// 跨会话收件箱状态机。
//
// 2026-12-15 用户实测（feedback_hub ↔ websupport-web 两个会话「说的话全对不上」）
// 对应的两个 bug：
//   · 忙时收到的消息排进内存队列，回合结束后没人排空 → 要等下一条新消息
//     到达才被顺带触发，且先投递的是**最早积压的旧消息**（错位）
//   · 轮询一到就把全部消息标已读（消息还在队列里）→ 进程重启就永久丢

const msg = (
  text: string,
  opts: { from?: string; timestamp?: string } = {},
): CrossSessionMailboxMessage => ({
  from: opts.from ?? 'session-b',
  text,
  timestamp: opts.timestamp ?? `2026-12-15T10:00:00.000Z`,
})

/** 假信箱：unread 列表 + 记录 markRead 调用（只移除被标的那几条）。 */
function makeMailbox(initial: CrossSessionMailboxMessage[] = []) {
  let unread = [...initial]
  const markReadCalls: CrossSessionMailboxMessage[][] = []
  return {
    get unread() {
      return unread
    },
    push(m: CrossSessionMailboxMessage) {
      unread.push(m)
    },
    readUnread: async () => [...unread],
    markRead: async (messages: CrossSessionMailboxMessage[]) => {
      markReadCalls.push(messages)
      const keys = new Set(messages.map(crossSessionMessageKey))
      unread = unread.filter((m) => !keys.has(crossSessionMessageKey(m)))
    },
    markReadCalls,
  }
}

describe('createCrossSessionInbox — 忙完要自己排空（不再等新消息触发）', () => {
  it('忙时收到 2 条：忙完后按 FIFO 投递，不用等下一条新消息', async () => {
    const mb = makeMailbox([msg('m1', { timestamp: 't1' }), msg('m2', { timestamp: 't2' })])
    let busy = true
    const delivered: string[] = []
    const inbox = createCrossSessionInbox({
      readUnread: mb.readUnread,
      markRead: mb.markRead,
      isBusy: () => busy,
      deliver: async (_from, text) => {
        busy = true
        delivered.push(text)
        busy = false
      },
    })

    await inbox.poll() // 忙：只排队，不投递
    expect(inbox.pendingCount()).toBe(2)
    expect(delivered).toEqual([])

    busy = false
    await inbox.poll() // 这一秒没有任何新消息 —— 仍要排空积压
    expect(delivered).toEqual(['m1', 'm2']) // FIFO：不是「新消息插队、旧消息压后」
    expect(inbox.pendingCount()).toBe(0)
    expect(mb.unread.length).toBe(0)
  })

  it('空闲时收到消息 → 立即投递', async () => {
    const mb = makeMailbox([msg('hi')])
    let busy = false
    const delivered: string[] = []
    const inbox = createCrossSessionInbox({
      readUnread: mb.readUnread,
      markRead: mb.markRead,
      isBusy: () => busy,
      deliver: async (_f, text) => {
        busy = true
        delivered.push(text)
        busy = false
      },
    })
    await inbox.poll()
    expect(delivered).toEqual(['hi'])
    expect(inbox.pendingCount()).toBe(0)
  })

  it('忙碌期间反复轮询不会把同一条消息重复入队', async () => {
    const mb = makeMailbox([msg('only-once')])
    let busy = true
    const inbox = createCrossSessionInbox({
      readUnread: mb.readUnread,
      markRead: mb.markRead,
      isBusy: () => busy,
      deliver: async () => {},
    })
    await inbox.poll()
    await inbox.poll()
    await inbox.poll()
    expect(inbox.pendingCount()).toBe(1)
  })

  it('回合结束显式 kick（drain）：不用等下一次 poll 就投递积压', async () => {
    const mb = makeMailbox([msg('queued-while-busy')])
    let busy = true
    const delivered: string[] = []
    const inbox = createCrossSessionInbox({
      readUnread: mb.readUnread,
      markRead: mb.markRead,
      isBusy: () => busy,
      deliver: async (_f, text) => {
        delivered.push(text)
      },
    })
    await inbox.poll()
    expect(delivered).toEqual([])
    busy = false
    await inbox.drain() // ideMode 在回合结束时（busy → false）调的就是它
    expect(delivered).toEqual(['queued-while-busy'])
  })
})

describe('createCrossSessionInbox — 投递完成才标已读（重启不丢）', () => {
  it('投递前不标已读（消息仍 unread，进程重启时新进程还能读到）', async () => {
    const mb = makeMailbox([msg('pending')])
    let busy = true
    const inbox = createCrossSessionInbox({
      readUnread: mb.readUnread,
      markRead: mb.markRead,
      isBusy: () => busy,
      deliver: async () => {},
    })
    await inbox.poll()
    expect(mb.markReadCalls.length).toBe(0)
    expect(mb.unread.length).toBe(1) // 还躺在信箱里
  })

  it('投递完成后才标已读，且只标这一条', async () => {
    const mb = makeMailbox([msg('m1', { timestamp: 't1' })])
    let busy = false
    const delivered: string[] = []
    const inbox = createCrossSessionInbox({
      readUnread: mb.readUnread,
      markRead: mb.markRead,
      isBusy: () => busy,
      deliver: async (_f, text) => {
        busy = true
        delivered.push(text)
        // 投递这一轮里，对方又发来一条（新到的不能跟着被标已读）
        if (text === 'm1') mb.push(msg('arrived-during-delivery', { timestamp: 't2' }))
        busy = false
      },
    })
    await inbox.poll()
    // m1 标了已读；投递期间新到的那条仍在信箱里（unread，没被顺手标掉）
    expect(mb.markReadCalls.length).toBe(1)
    expect(mb.markReadCalls[0]!.map((m) => m.text)).toEqual(['m1'])
    expect(mb.unread.map((m) => m.text)).toEqual(['arrived-during-delivery'])
    expect(delivered).toEqual(['m1'])
    expect(inbox.pendingCount()).toBe(0) // 新到的那条还没被 poll 读到

    await inbox.poll() // 下一轮轮询把它投出去
    expect(delivered).toEqual(['m1', 'arrived-during-delivery'])
    expect(mb.unread.length).toBe(0)
  })

  it('投递进行中（回合没结束）再次轮询：同一条不会重复入队，新到的正常排队', async () => {
    const mb = makeMailbox([msg('m1', { timestamp: 't1' })])
    let busy = false
    let releaseGate!: () => void
    const gate = new Promise<void>((r) => {
      releaseGate = r
    })
    const delivered: string[] = []
    const inbox = createCrossSessionInbox({
      readUnread: mb.readUnread,
      markRead: mb.markRead,
      isBusy: () => busy,
      deliver: async (_f, text) => {
        busy = true
        delivered.push(text)
        await gate
        busy = false
      },
    })

    const firstPoll = inbox.poll() // 开始投递 m1（挂在 gate 上）
    // 等 m1 进入投递
    await new Promise((r) => setTimeout(r, 0))
    expect(delivered).toEqual(['m1'])

    mb.push(msg('m2', { timestamp: 't2' }))
    await inbox.poll() // 回合进行中：m1 仍 unread（不能被重复入队），m2 入队
    // 队列里是 [在投递中的 m1, 排队的 m2] —— 没有重复的 m1
    expect(inbox.pendingCount()).toBe(2)

    releaseGate()
    await firstPoll
    expect(delivered).toEqual(['m1', 'm2']) // m1 完成后接着投 m2
    expect(inbox.pendingCount()).toBe(0)
    expect(mb.unread.length).toBe(0)
  })
})

describe('createCrossSessionInbox — 异常与结构化消息', () => {
  it('投递抛错：消息留在队头、不标已读，下次轮询重试成功', async () => {
    const mb = makeMailbox([msg('retry-me')])
    let busy = false
    let fail = true
    const delivered: string[] = []
    const inbox = createCrossSessionInbox({
      readUnread: mb.readUnread,
      markRead: mb.markRead,
      isBusy: () => busy,
      deliver: async (_f, text) => {
        if (fail) throw new Error('boom')
        delivered.push(text)
      },
    })
    await inbox.poll()
    expect(delivered).toEqual([])
    expect(inbox.pendingCount()).toBe(1)
    expect(mb.markReadCalls.length).toBe(0)

    fail = false
    await inbox.poll()
    expect(delivered).toEqual(['retry-me'])
    expect(inbox.pendingCount()).toBe(0)
    expect(mb.markReadCalls.length).toBe(1)
  })

  it('结构化消息（审批）就地处理并立即标已读，不进普通队列', async () => {
    const mb = makeMailbox([
      msg('{"type":"permission_response","request_id":"r1","subtype":"success"}'),
    ])
    let busy = false
    const handled: string[] = []
    const delivered: string[] = []
    const inbox = createCrossSessionInbox({
      readUnread: mb.readUnread,
      markRead: mb.markRead,
      isBusy: () => busy,
      deliver: async (_f, text) => {
        delivered.push(text)
      },
      handleStructured: (m) => {
        handled.push(m.text)
        return true
      },
    })
    await inbox.poll()
    expect(handled.length).toBe(1)
    expect(delivered).toEqual([])
    expect(inbox.pendingCount()).toBe(0)
    expect(mb.markReadCalls.length).toBe(1)
    expect(mb.unread.length).toBe(0)
  })
})
