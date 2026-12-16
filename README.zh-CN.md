# slim-cc

[English](README.md) | [简体中文](README.zh-CN.md)

**`slim-cc`（`2.1.348-slim.2`）** 是一款零运行时依赖、原生直连 API Key 的跨平台单文件洁净室编码 CLI，对齐上游 **`2.1.348`**，原生支持 **Windows x64**、**macOS（Apple Silicon / Intel）** 与 **Linux（x64 / ARM64）**。

> 隶属 `slim-*` 洁净室精简编码 Agent 家族：
> - **[`takagisangmie/slim-cc`](https://github.com/takagisangmie/slim-cc)**（`2.1.348-slim.2`，87–121 MiB —— Node 24 SEA · Skills · 自定义后台子代理 · Hooks · Worktree）
> - **[`takagisangmie/slim-agy`](https://github.com/takagisangmie/slim-agy)**（`1.5.31-slim.2`，8.3–23.6 MiB —— Go + Windows 内嵌 Python 3.13.3/`rg` · Cascade · Swarm · `update_steps` · ACP）
> - **[`takagisangmie/slim-cdx`](https://github.com/takagisangmie/slim-cdx)**（`0.177.4-slim.2`，6.5–11.2 MiB —— Go + Windows 内嵌 `rg` · 42× 精简 · Responses/Chat/Messages · `apply_patch`）

---

## 核心特性

- **双协议直接接入 API Key**
  - 同时支持 **Anthropic Messages API**（`/v1/messages`，`x-api-key`）与 **OpenAI Chat Completions API**（`/v1/chat/completions`，`Authorization: Bearer`，开箱兼容 OpenAI、DeepSeek、OpenRouter、Ollama、vLLM）。
  - 配置优先级：CLI 参数（`--provider`、`--api-key`、`--base-url`、`--model`）→ 环境变量（`ANTHROPIC_*`、`OPENAI_*`、`DEEPSEEK_API_KEY`、`CLAUDE_PROVIDER`）→ 本地持久化凭据（`auth login [--global]` / `/login` / `/config`）。
  - 命令行输出、流式事件、日志、Hook 与遥测均自动对活跃密钥动态脱敏。
- **跨平台单文件开箱即用**
  - 基于 Node 24 SEA 将全部 20 个 TypeScript 模块与 6 份提示词资源打入单个可执行文件，零 npm 运行时依赖，无需宿主机安装 Node.js、npm、Python 或 Git。
  - **Linux / macOS**：`Bash` 工具直接使用 `/bin/bash`（回退 `/bin/sh`）并通过进程组 `-pid` 回收子进程；`PowerShell` 工具需宿主机安装 `pwsh`。
  - **Windows**：`PowerShell` 工具按 `pwsh` → 系统自带 Windows PowerShell 5.1（UTF-8）→ `cmd.exe` 自动回退；`Bash` 工具需兼容的 Git Bash。
  - 无 Git 时工作树隔离自动回退为过滤后的目录副本（`dircopy`）。
- **完整 Agent 引擎（对齐 `2.1.348`）**
  - **Agent Skills**：从 `.claude/skills/*/SKILL.md`、`~/.claude/skills/*/SKILL.md` 与 `.claude/commands/*.md` 渐进式发现，支持 `Skill` 工具与 `/<skill>` 按需加载，自动展开 `${CLAUDE_SKILL_DIR}` 和 `$ARGUMENTS`。
  - **文件化自定义 Subagents**：支持 `.claude/agents/*.md`、`~/.claude/agents/*.md` 与 `--agents JSON`，支持 `tools`、`model`、`effort`、`isolation: "worktree"`、`background: true` 及独立 `autoCompactWindow`。
  - **会话级 `--worktree` / `-w`**（支持 `head`/`fresh`）、**扩展 Hooks**（`PreToolUse`、`PostToolUse`、`PostToolBatch`、`UserPromptSubmit`、`WorktreeCreate`、`WorktreeRemove`、`PreModelSwitch`、`ConfigChange`、`Stop` + **HTTP Hook** 与 `CLAUDE_EFFORT` 注入）、**MCP**（stdio / Streamable HTTP）、**Plan 模式**、**两级 `stale_read` 校验**与**自动压缩熔断**。

---

## 快速开始

前往 [GitHub Releases](https://github.com/takagisangmie/slim-cc/releases) 下载对应平台单文件及同一版本的 `SHA256SUMS.txt`：

| 系统 | 架构 | 下载文件 | 体积（`v2.1.348-slim.2`） |
|---|---|---|---:|
| Windows | x64 | `slim-cc-windows-amd64.exe` | 86.95 MiB |
| macOS | Apple Silicon | `slim-cc-darwin-arm64` | 116.30 MiB |
| macOS | Intel | `slim-cc-darwin-amd64` | 120.21 MiB |
| Linux | x64 | `slim-cc-linux-amd64` | 121.19 MiB |
| Linux | ARM64 | `slim-cc-linux-arm64` | 117.88 MiB |

### macOS 与 Linux

Linux 产物依赖与内嵌 Node 24 兼容的 glibc 环境；macOS 产物采用临时（ad-hoc）签名，未经公证。

```sh
(
  set -eu
  case "$(uname -m)" in
    x86_64) arch=amd64 ;;
    arm64|aarch64) arch=arm64 ;;
    *) echo '不支持的架构' >&2; exit 1 ;;
  esac
  case "$(uname -s)" in
    Darwin) app=slim-cc-darwin-$arch
      grep "  $app$" SHA256SUMS.txt | shasum -a 256 -c - ;;
    Linux) app=slim-cc-linux-$arch
      grep "  $app$" SHA256SUMS.txt | sha256sum -c - ;;
    *) echo '不支持的操作系统' >&2; exit 1 ;;
  esac
  chmod 0755 "$app"
  "./$app" --version
  "./$app" doctor
)
```

### Windows PowerShell

```powershell
Get-FileHash -Algorithm SHA256 .\slim-cc-windows-amd64.exe
.\slim-cc-windows-amd64.exe --version
.\slim-cc-windows-amd64.exe doctor
.\slim-cc-windows-amd64.exe auth status
```

### 认证与日常使用

以下示例假定已将可执行文件放入 `PATH` 并命名为 `slim-cc`（或直接写完整路径），并已通过环境变量或交互登录配置 API Key：

```sh
slim-cc auth login --provider openai --base-url https://api.deepseek.com --model deepseek-chat
slim-cc auth status
slim-cc skills
slim-cc -p "检查项目结构并运行测试"
slim-cc -w -p "在隔离工作树中重构模块 X"
slim-cc
```

`auth login` 默认写入工作区 `.clone/auth.json`，加 `--global` 写入 `~/.claude-clone/auth.json`（Unix 权限 `0600`，Windows 由目录 ACL 控制）。使用同范围的 `auth logout` 即可移除。

---

## 从源码构建与验证

在目标系统上使用原生 **Node.js 24.18.0+** 构建（无需 `npm install`）：

| 构建平台 | 构建期工具 |
|---|---|
| Windows x64 | Python 3 标准库（`scripts/sea-resource.py`，可用 `PYTHON` 覆盖） |
| Linux x64 / ARM64 | `PATH` 中的 `postject` 或 `npx --yes postject@1.0.0-alpha.6` |
| macOS Intel / Apple Silicon | `postject` + `codesign` |

```sh
node scripts/build-sea.mjs
node --test tests/layer1.test.ts
node --test tests/standalone.test.ts
```

可用 `node scripts/build-sea.mjs --out PATH` 指定输出路径。[GitHub Actions](.github/workflows/ci-release.yml) 会在全部 5 个原生平台上自动构建并跑完离线与单文件测试，推送 `v*` 标签后自动汇总发布 Release。

---

## 版本规范与免责声明

- **版本规范**：采用 `<官方版本号>-slim.<修订号>`（例如 `2.1.348-slim.2` 对应上游 `2.1.348`）。
- **免责声明**：本项目为面向研究与本地 API Key 使用的独立洁净室实现，**与 Anthropic 无任何关联、背书或赞助关系**，不包含任何商业产品的二进制、源码或专有提示词。源码采用 [MIT](LICENSE) 协议开源，第三方组件声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
