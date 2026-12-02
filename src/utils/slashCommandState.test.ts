// 「本回合已通过斜杠命令加载」的标记（Fix C 的数据层）。
//
// 三件事，缺一个都会静默出错：
//   1. mark → is 为真            （不然 SkillTool 的 no-op 分支永远不进）
//   2. clear 之后 is 为假        （不然下一回合再调同一个 skill 会被永久 no-op，
//                                 模型拿到的是「已加载，直接继续」，而上下文里其实没有）
//   3. 名字**精确匹配**，不模糊  （`handoff` 和 `handoff-compact` 是两个 skill）
//
// 第 2 条最贵：`clearSlashLoaded` 原来只在一个 try/finally 里调用，
// 交互路径靠每回合开头清。谁把它删了或挪错位置，症状是「用过一次 /xxx 之后，
// 之后的对话里模型再调它永远无效」—— 不报错、不进日志。

import { beforeEach, describe, expect, it } from 'bun:test'
import {
  markSlashLoaded,
  isSlashLoaded,
  clearSlashLoaded,
} from './slashCommandState.js'

beforeEach(() => {
  clearSlashLoaded()
})

describe('slash-loaded 标记', () => {
  it('未标记的名字一律为假', () => {
    expect(isSlashLoaded('handoff')).toBe(false)
    expect(isSlashLoaded('')).toBe(false)
  })

  it('mark 之后为真，且只对标记过的名字为真', () => {
    markSlashLoaded('handoff')
    expect(isSlashLoaded('handoff')).toBe(true)
    expect(isSlashLoaded('handoff-compact')).toBe(false) // 精确匹配，不是前缀
    expect(isSlashLoaded('Handoff')).toBe(false) // 大小写敏感
  })

  it('clear 之后全部为假 —— 新回合不该继承上一回合的标记', () => {
    markSlashLoaded('a')
    markSlashLoaded('b')
    clearSlashLoaded()
    expect(isSlashLoaded('a')).toBe(false)
    expect(isSlashLoaded('b')).toBe(false)
  })

  it('重复 mark 是幂等的（Set 语义），不会因为标两次就出问题', () => {
    markSlashLoaded('x')
    markSlashLoaded('x')
    expect(isSlashLoaded('x')).toBe(true)
    clearSlashLoaded()
    expect(isSlashLoaded('x')).toBe(false) // 一次 clear 就清干净
  })
})
