# slim-cc

**A zero-dependency, API-key-native, single-file clean-room coding CLI** tracking upstream **`2.1.348`** (`2.1.348-slim.1`).

> **3.40× smaller** than the upstream 300.5 MiB binary (**88.3 MiB** single Windows x64 `.exe`, zero npm dependencies, zero host Node/Git/pwsh/Bash required).
>
> Part of the `slim-*` clean-room coding agent family:
> - **[`takagisangmie/slim-cc`](https://github.com/takagisangmie/slim-cc)** (`2.1.348-slim.1`, 88.3 MiB — Node 24 SEA · Skills · Custom Subagents · Hooks · Worktree)
> - **[`takagisangmie/slim-agy`](https://github.com/takagisangmie/slim-agy)** (`1.5.31-slim.1`, 23.6 MiB — Go PE Overlay + Python 3.13.3 + `rg` · Cascade · Swarm · `update_steps` · ACP)
> - **[`takagisangmie/slim-cdx`](https://github.com/takagisangmie/slim-cdx)** (`0.177.4-slim.1`, 11.2 MiB — Go PE Overlay + `rg` · 42× smaller · Responses/Chat/Messages · `apply_patch`)

---

## Highlights / 核心特性

- **Direct API Key Access (Dual Protocol / 双协议直连)**
  - **Anthropic Messages API** (`/v1/messages`, `x-api-key`) & **OpenAI Chat Completions API** (`/v1/chat/completions`, `Authorization: Bearer`, works out of the box with OpenAI, DeepSeek, OpenRouter, Ollama, vLLM).
  - Precedence: CLI flags (`--provider`, `--api-key`, `--base-url`, `--model`) → Environment variables (`ANTHROPIC_*`, `OPENAI_*`, `DEEPSEEK_API_KEY`, `CLAUDE_PROVIDER`) → Persisted auth (`auth login [--global]` / `/login` / `/config`).
  - Dynamic secret redaction across output, logs, hooks, and telemetry.
- **Zero-Host-Dependency Single Executable (零宿主机依赖单文件)**
  - Node 24 SEA bundles all 20 TypeScript modules + 6 embedded prompt resources into one `slim-cc.exe`.
  - Shell fallback: `pwsh` → built-in Windows PowerShell 5.1 (UTF-8) → `cmd.exe`; isolation fallback: `git worktree` → filtered `dircopy`.
- **Full Agent Harness (`2.1.348` feature alignment)**
  - **Agent Skills**: progressive discovery from `.claude/skills/*/SKILL.md`, `~/.claude/skills/*/SKILL.md`, and `.claude/commands/*.md`, on-demand `Skill` tool & `/<skill>` invocation with `${CLAUDE_SKILL_DIR}` and `$ARGUMENTS`.
  - **File-based Custom Subagents**: `.claude/agents/*.md`, `~/.claude/agents/*.md`, and `--agents JSON` supporting `tools`, `model`, `effort`, `isolation: "worktree"`, `background: true`, and independent `autoCompactWindow`.
  - **Session `--worktree` / `-w`** with `head`/`fresh` baseRef, **Extended Hooks** (`PreToolUse`, `PostToolUse`, `PostToolBatch`, `UserPromptSubmit`, `WorktreeCreate`, `WorktreeRemove`, `PreModelSwitch`, `ConfigChange`, `Stop`, plus **HTTP Hooks** & `CLAUDE_EFFORT`), **MCP** (stdio & Streamable HTTP), **Plan Mode**, **Two-level `stale_read`**, and **Compaction Circuit Breakers**.

---

## Quick Start / 快速开始

Download `slim-cc.exe` from [GitHub Releases](https://github.com/takagisangmie/slim-cc/releases) and run anywhere on Windows 10/11 x64:

```powershell
# 1) Configure your API key (Anthropic / OpenAI / DeepSeek / OpenRouter / Ollama)
.\slim-cc.exe auth login --provider openai --base-url https://api.deepseek.com --model deepseek-chat
# Or Anthropic Messages API:
.\slim-cc.exe auth login --provider anthropic --model claude-sonnet-4-6

# 2) Check status (redacted) & skills
.\slim-cc.exe auth status
.\slim-cc.exe skills

# 3) Run single-shot or interactive REPL
.\slim-cc.exe -p "Inspect the repo structure and run tests"
.\slim-cc.exe -w -p "Refactor module X in an isolated worktree"
.\slim-cc.exe
```

---

## Build & Verify from Source / 从源码构建与验证

Requires Windows x64, Node.js 24+ (zero `npm install`), and Python 3 standard library (build-time only for Win32 SEA resource injection):

```powershell
node scripts/build-sea.mjs
node --test tests/layer1.test.ts
node --test tests/standalone.test.ts
```

---

## Versioning & Disclaimer / 版本规范与免责声明

- **Versioning**: `<upstream-version>-slim.<patch>` (e.g., `2.1.348-slim.1` tracks upstream `2.1.348`).
- **Disclaimer**: This is an independent clean-room implementation created for research and local API-key usage. It is **not affiliated with, endorsed by, or sponsored by Anthropic**. No proprietary binaries, source code, or prompts from any commercial product are included. Licensed under [MIT](LICENSE); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
