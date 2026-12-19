# 新机器恢复：逆向 / 反编译工具链

> 只记**不能靠重复安装自动回来**的东西（脚本、REA MCP 注册、官方 exe）。
> GUI / 插件 / 技能 / 记忆等按常规恢复，不在此文范围。
> 换机时间：2026-12-19 实测环境（Windows 11，用户 `MR`）。

## 一览

| 组件 | 在哪 | 新机怎么恢复 |
|---|---|---|
| `extract-bun-standalone.ts` + 单测 + 布局文档 | 本仓库 git（`c978a336`） | `git clone` 即可 |
| `proxy_stream.py`（抓包） | 本仓库 git | clone 即可；纯 Python 标准库 |
| Bun 运行时（1.3.13） | 项目依赖 | `bun install` / `./install-tools.sh` |
| 官方 exe 2.1.353 | npm 平台包（不进仓库） | `npm pack @anthropic-ai/claude-code-win32-x64@2.1.353` |
| `temp/bun-modules` 提取产物 | 由脚本生成 | 跑一遍脚本（秒级，见 §3） |
| **REA MCP（`rea` server）+ 技能** | npx 安装 + `~/.claude.json` 注册（**机器本地路径**） | 见 §1，必须重新注册 |

## 1. REA MCP（唯一要重新注册的）

### 前置：Node 版本必须 ≥ 24.22.1（或 22.23.4+ / 26.12.1+）

REA 7.2.0 的 `engines.node` 是 `^22.23.4 || ^24.22.1 || >=26.12.1`。系统自带
Node 24.18 会被直接拒绝：

```
REA requires Node.js 22.x (>=22.23.4), 24.x (>=24.22.1), 26.12.1+; this process runs Node.js 24.18.0.
```

下便携版 Node 24.22.1（本机做法，约 107 MB）：

```bash
# Git Bash
curl -sL -o node.zip https://nodejs.org/dist/v24.22.1/node-v24.22.1-win-x64.zip
unzip node.zip -d "$LOCALAPPDATA/Programs"
export PATH="$(cygpath "$LOCALAPPDATA")/Programs/node-v24.22.1-win-x64:$PATH"
node --version   # v24.22.1
```

也可以直接装系统级 Node 24.22.1+，只要 `PATH` 里第一个 `node` 是合规版本。

### 跑 setup（在项目外的任意可信目录）

```bash
cd ~
npx --yes rea-agents@7.2.0 setup --client claude_code --yes
```

它会：

- 备份 `~/.claude.json` → `~/.claude.json.rea.backup`
- 在 `~/.claude.json` 写入 `mcpServers.rea`：
  `command = <当时运行的 node.exe 绝对路径>`，
  `args = [<npx 缓存>/node_modules/rea-agents/scripts/rea.mjs, "mcp"]`
- 安装技能 `~/.claude/skills/reverse-engineer-anything`

> ⚠️ **先 `export PATH` 再跑 setup**：注册里写的是运行 setup 时那个 `node.exe`
> 的绝对路径，npx 缓存路径也一样，都是机器本地绝对路径。

### 验证

```bash
npx --yes rea-agents@7.2.0 mcp doctor --json
# → "healthy": true, inventory.tools.observed = 288, server.version = 7.2.0
```

然后**重启 Claude Code**，`/mcp` 里能看到 `rea`，模型侧走 MCP 自动 defer
（ToolSearch 按需加载，288 个工具的 schema 约 478 KB）。

### 坑

- **不要拷旧机的 `~/.claude.json` 就当恢复**：里面 `mcpServers.rea` 的
  `command` / `args` 指向旧机的便携 Node 和 npx 缓存，新机起不来。重跑
  setup 会覆盖成新路径。
- npx 缓存（`%LOCALAPPDATA%\npm-cache\_npx\<hash>`）可能被 npm 清掉；失效时
  重跑同一条 setup 即可。
- 分析引擎 Ghidra / IDA / JADX / Kuna 本机**都没配**（`doctor` 报
  `not_configured`），不是必须；不配只是没有反编译能力，其余工具照常可用。

## 2. 官方 exe 2.1.353

真二进制在平台包 `@anthropic-ai/claude-code-win32-x64` 里（主包的 `bin/claude.exe`
只是报错占位脚本）：

```bash
mkdir -p temp/official && cd temp/official
npm pack @anthropic-ai/claude-code-win32-x64@2.1.353
tar -xzf anthropic-ai-claude-code-win32-x64-2.1.353.tgz
sha256sum package/claude.exe
# 133e0a0bcd1da2ce0184474e050d8976e76b8697e499b46b537adb4af905c9db
# 326,468,768 字节，Bun v1.5.0 (6a65ecb61) Windows x64
```

## 3. 跑提取 + 单测

在仓库根目录：

```bash
bun scripts/reverse-engineering/extract-bun-standalone.ts \
    --exe temp/official/package/claude.exe --out temp/bun-modules

# 期望：modules: 162  zst decoded: 151  failures: 0
# 产物：temp/bun-modules/{raw,decoded,manifest.json}
# decoded/ 含 12 个 SKILL-*.md、14 个 README-*.md、1 个 SCHEMA-*.md
# （共 151 个 zst → .md 103 / .txt 40 / .py 6 / .sh 2，约 6.7 MB）

bun test scripts/reverse-engineering/extract-bun-standalone.test.ts
# 期望：7 pass
```

`temp/` 已 gitignore，提取产物不用提交；布局与验证细节见
[bun-standalone-1.5.0.md](./bun-standalone-1.5.0.md)。

> zstd 解压走 Bun 内置的 `node:zlib.zstdDecompressSync`（Bun 1.3.13 实测）。

## 4. 代理抓包（备用工具，无需恢复）

`python scripts/reverse-engineering/proxy_stream.py` 纯标准库。用法见
[reverse-engineering-guide.md](./reverse-engineering-guide.md)「方法一」。