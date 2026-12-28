# Bun 1.5.0 独立可执行文件布局（模块表解析）

> 目标：从官方 `claude.exe`（Bun 1.5.0 编译）里提取嵌入的 162 个模块。
> 工具：`scripts/reverse-engineering/extract-bun-standalone.ts`（Bun 运行，内置 zstd）。
> 实测对象：官方 2.1.353 `claude.exe`，sha256 `133e0a0bcd1da2ce0184474e050d8976e76b8697e499b46b537adb4af905c9db`，
> 326,468,768 字节，`Bun v1.5.0 (6a65ecb61) Windows x64`。

## 背景

REA 7.2.0 的 `BunStandaloneArtifactReader` 只认 **1.3.3（36 字节记录）** 和
**1.3.9（52 字节记录）** 两种布局。1.5.0 的 trailer 语义变了，REA 直接识别失败
（只报成普通 `pe`）。本文件记录 1.5.0 的实际布局，脚本就是按它写的。

## 布局（官方 2.1.353 实测偏移）

```
file (326,468,768 B):
  ... PE 段 ...
  91,975,672  payload 前缀 16 B: [u64 0][u64 byte_count=234,482,589]
  91,975,688  pointer_base = offsets_start − byte_count   ← 所有指针从这里起算
              319,549,445..326,441,200  模块内容区（157 个非空 blob，每个后跟 1 个 0）
              326,441,201..326,448,204  名字池（NUL 结尾，B:/~BUN/root/...）
              326,448,753..326,457,177  模块表（52 B × 162 = 8,424 B）   ← pointer_base+234,473,065
              326,458,057..326,458,275  argv（219 B，末尾 326,458,276 是 0）  ← pointer_base+234,482,369
  326,458,277..326,458,308  offsets（32 B）
  326,458,309..326,458,324  sentinel "\n---- Bun! ----\n"（16 B）
  326,458,325..326,458,367  43 B 构建元数据（不属于模块表）
  326,458,368..326,468,767  PE certificate table（0x13755c00, 10,400 B，到文件尾）
```

### trailer（sentinel 前 32 字节，小端）

| 偏移 | 类型 | 含义 | 官方 2.1.353 值 |
|---|---|---|---|
| 0 | u64 | byte_count = `offsets_start − pointer_base` | 234,482,589 |
| 8 | u32 | module_table_offset（相对 pointer_base） | 234,473,065 |
| 12 | u32 | module_table_length（= 52 × 模块数） | 8,424 → 162 个 |
| 16 | u32 | entry_point_id | 0 |
| 20 | u32 | compile_exec_argv_offset | 234,482,369 |
| 24 | u32 | compile_exec_argv_length | 219 |
| 28 | u32 | flags | 0x417f |

与 1.3.9 的差别：1.3.9 的 `payloadLength = byte_count + 48`（含 offsets + sentinel），
且 `payloadOffset = offsets_start − payloadLength`；1.5.0 的 `byte_count` 不含
offsets 和 sentinel，`pointer_base = offsets_start − byte_count` 直接就是指针基准。
文件里可能有假 sentinel（字符串常量里出现 `\n---- Bun! ----\n`），脚本会从后往前
逐个候选试解析，直到模块表合法为止。

### 模块记录（52 字节）

| 偏移 | 类型 | 含义 |
|---|---|---|
| 0 | u32 | name_offset（相对 pointer_base） |
| 4 | u32 | name_length（不含 NUL） |
| 8 | u32 | contents_offset（相对 pointer_base） |
| 12 | u32 | contents_length |
| 16 | u32 | sourcemap_offset（本 exe 全 0） |
| 20 | u32 | sourcemap_length（全 0） |
| 24 | u32 | bytecode_offset（全 0） |
| 28 | u32 | bytecode_length（全 0） |
| 32 | u32 | module_info_offset（全 0） |
| 36 | u32 | module_info_length（全 0） |
| 40 | u32 | bytecode_origin_offset（全 0） |
| 44 | u32 | bytecode_origin_length（全 0） |
| 48 | 4B | meta：`[encoding, loader, module_format, side]` 原始字节 |

**meta 字节分布（162 条）**：`00 05 00 01` × 155、`01 01 01 00` × 5、`00 0a 00 01` × 2。
按 REA 的枚举表：`loader` 5=`file`（资源）、10=`napi`（.node 原生模块）；
`01 01 01 00` = `utf8 / js / esm / server` 是 5 个没有内容的入口模块
（`cli`、`hooks-worker.js`、`leak-scan-canary.js`、`audio-capture.js`、`voice-call.js` —— 它们
`contents_length = 0`，真正代码在 JSC 字节码区）。

### 名字与内容

- 名字池起始于 `pointer_base + 234,465,513`，全部是 `B:/~BUN/root/...`。
- 内容区 157 个非空 blob 紧挨着排（相邻 blob 之间恰好隔 1 个 `0x00` 分隔字节，
  不是对齐填充）；5 个零长度模块（上面那 5 个入口）没有 blob。
- `.zst` 模块用标准 zstd 帧（魔数 `28 b5 2f fd`），可直接
  `Bun.zstdDecompressSync()` / Node ≥22.15 `zlib.zstdDecompressSync()` 解压。
- 模块表之后到 argv 之间有 880 字节 0 填充。

## 提取结果（官方 2.1.353）

| 类别 | 数量 | 说明 |
|---|---:|---|
| 模块总数 | 162 | 名字唯一，全部 NUL 终止 |
| `.zst`（解压后 `.md` 103 / `.txt` 40 / `.py` 6 / `.sh` 2） | 151 | 全部解压成功 |
| `.js` | 6 | 4 个入口为空（`hooks-worker.js` 等）+ 2 个有内容（`chart.umd.min.js`、`hljsBundle.generated.min.js`） |
| 无扩展名 | 1 | `cli`（空入口） |
| `.node` | 2 | `audio-capture.node`、`voice-call.node`（4.2 MB） |
| `.asset` | 2 | `anthropicSans400.woff2`、`anthropicSerif400.woff2` |
| 解压后总计 | 6,732,759 B | — |

其中含 12 个 `SKILL-*.md`、14 个 `README-*.md`、1 个 `SCHEMA-*.md`，以及大量
`managed-agents-*`、`tool-use-*` 文档。

## 用法

```bash
# 官方 exe 自行准备（temp/ 已 gitignore）
bun scripts/reverse-engineering/extract-bun-standalone.ts \
    --exe temp/claude.exe --out temp/bun-modules

# 输出：
#   temp/bun-modules/raw/          原始字节（路径去掉 B:/~BUN/root/ 前缀）
#   temp/bun-modules/decoded/      *.zst 解压后的文件（.zst 后缀去掉）
#   temp/bun-modules/manifest.json trailer 字段 + 162 条记录 + 偏移/长度
```

`--no-decompress` 可只导原始 blob；`--help` 看参数。脚本按记录里的指针直接
切片，不依赖上面任何偏移常量。

## 验证记录

- **对拍**：用独立 Python 解析同一套偏移公式，逐条比对 `raw/` 的 162 个文件，
  字节一致 162/162；151 个 `.zst` 全部解压成功（0 失败）。
- **单测**：`bun test scripts/reverse-engineering/extract-bun-standalone.test.ts`
  6 条用例（合成最小 1.5.0 二进制，覆盖正常解析 / 假 sentinel / 表长错 /
  entry_point_id 越界 / 缺 NUL / 前缀不符）。把 NUL 检查改成恒 false 后
  对应用例变红（变异验证），恢复后 6 pass。
- **兼容性**：拿本仓 Bun 1.3.13 编的 `dist/claude.exe` 试跑也能解析
  （1 个模块 `B:/~BUN/root/claude.exe`，25 MB）—— 1.5.0 布局的字段宽度与
  1.3.9 的 52 字节记录刚好一致。

## 已知边界

- 只做了**表 + 内容**的解析；sourcemap / bytecode / module_info 在本 exe 中全 0，
  未做进一步处理。
- 5 个入口模块 `contents_length=0`：真实代码是 JSC 字节码（不可反编译），
  这部分不在脚本能力内 —— 官方系统提示词仍可从 `.bundata` 的明文字符串里搜。
- sentinel 之后的 10,443 字节（43 B 元数据 + 10,400 B PE 证书表）不属于模块表；
  脚本不碰它。**sentinel 不在文件尾**，所以不能假定「最后 48 字节是 trailer」。