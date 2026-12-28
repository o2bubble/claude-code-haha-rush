// ── WebFetch offset（分段读取）纯函数测试 ──
//
// 锁住 ticket 04 的三条验收：
//  ① 从 offset 起送入二次模型，窗口上限仍是 MAX_MARKDOWN_LENGTH
//  ② offset 超出长度时给出「无内容可读」而不是报错
//  ③ 不传 offset 时行为与现在一致（等价于 offset=0，原有截断文本不变）
//
// 只测纯函数，不碰网络。

import { describe, it, expect } from 'bun:test'
import {
  continuationNote,
  MAX_MARKDOWN_LENGTH,
  nothingLeftToReadMessage,
  prepareMarkdownChunk,
} from './utils.js'

const page = (len: number) =>
  Array.from({ length: len }, (_, i) => String.fromCharCode(97 + (i % 26))).join('')

describe('prepareMarkdownChunk — offset 切片', () => {
  it('从 offset 起截取，覆盖长度不超过窗口上限', () => {
    const content = page(150)
    const chunk = prepareMarkdownChunk(content, 100)
    expect(chunk.hasContent).toBe(true)
    expect(chunk.content).toBe(content.slice(100))
    expect(chunk.truncated).toBe(false)
    expect(chunk.nextOffset).toBeNull()
  })

  it('短页从中间开始只给剩余部分', () => {
    const content = '0123456789'
    const chunk = prepareMarkdownChunk(content, 7)
    expect(chunk.content).toBe('789')
    expect(chunk.truncated).toBe(false)
    expect(chunk.nextOffset).toBeNull()
  })

  it('页面长于窗口时截到 MAX_MARKDOWN_LENGTH 并给出 nextOffset', () => {
    const content = page(MAX_MARKDOWN_LENGTH + 500)
    const chunk = prepareMarkdownChunk(content, 0)
    expect(chunk.content.length).toBe(MAX_MARKDOWN_LENGTH)
    expect(chunk.truncated).toBe(true)
    expect(chunk.nextOffset).toBe(MAX_MARKDOWN_LENGTH)
  })

  it('第二次调用从上次的 nextOffset 接上，读到底', () => {
    const content = page(MAX_MARKDOWN_LENGTH + 500)
    const first = prepareMarkdownChunk(content, 0)
    const second = prepareMarkdownChunk(content, first.nextOffset!)
    expect(second.content).toBe(content.slice(MAX_MARKDOWN_LENGTH))
    expect(second.truncated).toBe(false)
    expect(second.nextOffset).toBeNull()
  })

  it('offset 在窗口外但不到底 → 截断并指向下一段', () => {
    const content = page(MAX_MARKDOWN_LENGTH + 11)
    const chunk = prepareMarkdownChunk(content, 10)
    expect(chunk.content.length).toBe(MAX_MARKDOWN_LENGTH)
    expect(chunk.truncated).toBe(true)
    expect(chunk.nextOffset).toBe(10 + MAX_MARKDOWN_LENGTH)
  })
})

describe('prepareMarkdownChunk — 边界与越界', () => {
  it('offset 等于长度 → 无内容，不抛', () => {
    const chunk = prepareMarkdownChunk('hello', 5)
    expect(chunk.hasContent).toBe(false)
    expect(chunk.content).toBe('')
    expect(chunk.nextOffset).toBeNull()
  })

  it('offset 超过长度 → 无内容，不抛', () => {
    const chunk = prepareMarkdownChunk('hello', 999)
    expect(chunk.hasContent).toBe(false)
    expect(chunk.content).toBe('')
  })

  it('空页面 → 无内容', () => {
    expect(prepareMarkdownChunk('', 0).hasContent).toBe(false)
    expect(prepareMarkdownChunk('', 100).hasContent).toBe(false)
  })

  it('默认 offset 等价于 0', () => {
    expect(prepareMarkdownChunk('abcdef').content).toBe(
      prepareMarkdownChunk('abcdef', 0).content,
    )
  })

  it('负数 offset 被夹到 0', () => {
    const chunk = prepareMarkdownChunk('abcdef', -5)
    expect(chunk.content).toBe('abcdef')
  })
})

describe('continuationNote / nothingLeftToReadMessage', () => {
  it('续读提示带上 nextOffset', () => {
    const note = continuationNote(12345)
    expect(note).toContain('offset: 12345')
    expect(note).toContain('Content truncated due to length')
  })

  it('无内容消息包含 offset 数值且不说 truncated', () => {
    const msg = nothingLeftToReadMessage(500)
    expect(msg).toContain('Nothing left to read from offset 500')
    expect(msg).not.toContain('Content truncated')
  })
})