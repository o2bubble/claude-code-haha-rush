// ── 跨会话收件箱：轮询 → 排队 → 投递 ──
//
// GUI/IDE 会话（ideMode.ts）收别的会话发来的消息：每秒读自己的信箱
// （~/.claude/teams/_sessions/inboxes/session-<pid>.json），空闲就注入成一
// 个新回合，忙就排队。
//
// 从 ideMode.ts 抽出来单独成模块，因为这里有两个容易写错、又很难从「界面
// 看起来还行」察觉的性质，需要单独测（2026-12-15 用户实测，两个会话互相说
// 的话全对不上）：
//
// ① **忙完要自己排空**。旧实现只在「这一秒读到了新未读消息」时才调用排空
//    —— 回合结束、busy 变 false 之后，积压在内存队列里的消息没人管，直到
//    **下一条新消息到达**才被顺带触发：那时从队头取出的是**最早积压的旧
//    消息**（FIFO），于是用户看到「发出去的消息收到回复了，但收到的是好
//    多轮之前发的那条」。实测延迟 8 分钟~1.5 小时，且下一条新消息永远排
//    在旧消息后面。
//    现在：每次轮询都尝试排空（不管这一秒有没有新消息），回合结束还会
//    显式 drain 一次；空闲时把积压按 FIFO 逐条投递。
//
// ② **投递完成才标已读**。旧实现读完未读就 `markMessagesAsRead` 把**全部**
//    消息标已读（连刚到的都算），而消息还在内存队列里等空闲。这期间进程
//    重启（GUI 重启 → 换了 pid）：队列没了、信箱里 read=true → 消息既没
//    进会话，也再不会被读到（实测丢了 10 条）。
//    现在：文本消息在**整轮跑完**之后才按 (from, timestamp, text) 认领已
//    读；投递前它仍 unread，每次轮询都会读到，用 knownKeys 去重避免重复
//    入队。结构化消息（审批转发/响应）就地处理，处理完立即标已读。
//
// poll 与 drain 各自有防重入标记：tick 是 setInterval 每秒发的，而 drain
// 会 await 整轮（可能几分钟）。

export type CrossSessionMailboxMessage = {
  from: string
  text: string
  timestamp?: string
}

export interface CrossSessionInboxDeps {
  /** 读自己信箱里的未读消息（信箱层负责过滤 read=true）。 */
  readUnread: () => Promise<CrossSessionMailboxMessage[]>
  /** 把指定的这一批消息在信箱里标已读 —— **不能**顺手把别的（新到的）也标了。 */
  markRead: (messages: CrossSessionMailboxMessage[]) => Promise<void>
  /** 此刻是否正忙（跑着别的回合）→ 忙时只排队、不注入。 */
  isBusy: () => boolean
  /** 把一条消息注入成一轮（广播给 GUI + 起回合），整轮跑完才 resolve。 */
  deliver: (from: string, text: string) => Promise<void>
  /**
   * 结构化消息（审批请求/响应等）就地处理。返回 true 表示已消化
   * （随后立即标已读、不进普通队列）。不提供 / 返回 false → 当普通文本。
   */
  handleStructured?: (m: CrossSessionMailboxMessage) => boolean
  log?: (msg: string) => void
}

export interface CrossSessionInbox {
  /** 跑一轮：读未读 → 入队 / 处理结构化消息 → 尝试排空。可频繁调用（重叠调用直接跳过）。 */
  poll(): Promise<void>
  /** 空闲时按 FIFO 逐条投递队列；忙 / 已在投递中则直接返回。 */
  drain(): Promise<void>
  /** 队列里排着的消息数。 */
  pendingCount(): number
}

/** 消息身份（信箱消息没有 id）：(from, timestamp, text) 三元组。 */
export function crossSessionMessageKey(m: CrossSessionMailboxMessage): string {
  return `${m.from}\u0000${m.timestamp ?? ''}\u0000${m.text}`
}

export function createCrossSessionInbox(
  deps: CrossSessionInboxDeps,
): CrossSessionInbox {
  type Queued = CrossSessionMailboxMessage & { key: string }
  const queue: Queued[] = []
  // 已入队 / 正在投递的消息 key。文本消息投递完成前仍是 unread（见 ②），
  // 每次轮询都会再读到 —— 没有这个集合就会重复入队、重复投递。
  const knownKeys = new Set<string>()
  let polling = false
  let draining = false
  const log = (m: string) => deps.log?.(m)

  const drain = async (): Promise<void> => {
    if (draining) return
    draining = true
    try {
      while (!deps.isBusy() && queue.length > 0) {
        const next = queue[0]!
        try {
          await deps.deliver(next.from, next.text)
        } catch (e) {
          // 留在队头、不标已读 —— 下一轮 poll 再试，消息不丢
          log(
            `[cross-session] 投递失败，保留在队列: ${e instanceof Error ? e.message : String(e)}`,
          )
          break
        }
        queue.shift()
        try {
          await deps.markRead([next])
          knownKeys.delete(next.key)
        } catch (e) {
          // 没标掉 → key 留在 knownKeys：下轮 poll 读到它也不会重复入队
          log(
            `[cross-session] 标记已读失败: ${e instanceof Error ? e.message : String(e)}`,
          )
        }
      }
    } finally {
      draining = false
    }
  }

  const poll = async (): Promise<void> => {
    if (polling) return
    polling = true
    try {
      const unread = await deps.readUnread()
      const structured: CrossSessionMailboxMessage[] = []
      for (const m of unread) {
        if (typeof m.text !== 'string' || m.text.length === 0) continue
        if (deps.handleStructured?.(m)) {
          structured.push(m)
          continue
        }
        const key = crossSessionMessageKey(m)
        if (knownKeys.has(key)) continue // 已在队列 / 正在投递
        knownKeys.add(key)
        queue.push({ ...m, key })
      }
      if (structured.length > 0) {
        try {
          await deps.markRead(structured)
        } catch (e) {
          log(
            `[cross-session] 标记结构化消息已读失败: ${e instanceof Error ? e.message : String(e)}`,
          )
        }
      }
    } catch (e) {
      log(
        `[cross-session] 轮询失败: ${e instanceof Error ? e.message : String(e)}`,
      )
    } finally {
      polling = false
    }
    // 不管这一秒有没有新消息，都试一次排空 —— 上一回合结束时可能留下积压。
    // （旧实现只在 unread.length > 0 时才走到排空，积压要等下一条新消息触发。）
    await drain()
  }

  return { poll, drain, pendingCount: () => queue.length }
}
