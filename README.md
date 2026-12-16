# slim-cc

[English](README.md) | [简体中文](README.zh-CN.md)

**`slim-cc` (`2.1.348-slim.2`)** is a zero-dependency, API-key-native, single-file clean-room coding CLI for **Windows x64**, **macOS (Apple Silicon & Intel)**, and **Linux (x64 & ARM64)** tracking upstream `2.1.348`.

> Part of the `slim-*` clean-room coding agent family:
> - **[`takagisangmie/slim-cc`](https://github.com/takagisangmie/slim-cc)** (`2.1.348-slim.2`, 87–121 MiB — Node 24 SEA · Skills · Custom Subagents · Hooks · Worktree)
> - **[`takagisangmie/slim-agy`](https://github.com/takagisangmie/slim-agy)** (`1.5.31-slim.2`, 8.3–23.6 MiB — Go + Windows Python 3.13.3/`rg` · Cascade · Swarm · `update_steps` · ACP)
> - **[`takagisangmie/slim-cdx`](https://github.com/takagisangmie/slim-cdx)** (`0.177.4-slim.2`, 6.5–11.2 MiB — Go + Windows `rg` · 42× smaller · Responses/Chat/Messages · `apply_patch`)

---

## Highlights

- **Direct API Key Access (Dual Protocol)**
  - **Anthropic Messages API** (`/v1/messages`, `x-api-key`) and **OpenAI Chat Completions API** (`/v1/chat/completions`, `Authorization: Bearer` — works out of the box with OpenAI, DeepSeek, OpenRouter, Ollama, and vLLM).
  - Precedence: CLI flags (`--provider`, `--api-key`, `--base-url`, `--model`) → Environment variables (`ANTHROPIC_*`, `OPENAI_*`, `DEEPSEEK_API_KEY`, `CLAUDE_PROVIDER`) → Persisted profiles (`auth login [--global]` / `/login` / `/config`).
  - Dynamic secret redaction across CLI output, streams, logs, hooks, and telemetry.
- **Single-File Cross-Platform Executable**
  - Node 24 SEA bundles all 20 TypeScript modules and 6 prompt resources into one executable with zero npm runtime dependencies.
  - On **Linux and macOS**, the `Bash` tool uses `/bin/bash` (falling back to `/bin/sh`) and cleans up process groups via `-pid`; `PowerShell` requires `pwsh`.
  - On **Windows**, the `PowerShell` tool falls back `pwsh` → built-in Windows PowerShell 5.1 (UTF-8) → `cmd.exe`; `Bash` requires a compatible Git Bash installation.
  - Worktree isolation automatically falls back to a filtered directory copy (`dircopy`) when Git is unavailable.
- **Full Agent Harness (`2.1.348` feature alignment)**
  - **Agent Skills**: progressive discovery from `.claude/skills/*/SKILL.md`, `~/.claude/skills/*/SKILL.md`, and `.claude/commands/*.md`, on-demand `Skill` tool and `/<skill>` invocation with `${CLAUDE_SKILL_DIR}` and `$ARGUMENTS`.
  - **File-based Custom Subagents**: `.claude/agents/*.md`, `~/.claude/agents/*.md`, and `--agents JSON` supporting `tools`, `model`, `effort`, `isolation: "worktree"`, `background: true`, and independent `autoCompactWindow`.
  - **Session `--worktree` / `-w`** with `head`/`fresh` baseRef, **Extended Hooks** (`PreToolUse`, `PostToolUse`, `PostToolBatch`, `UserPromptSubmit`, `WorktreeCreate`, `WorktreeRemove`, `PreModelSwitch`, `ConfigChange`, `Stop`, plus **HTTP Hooks** and `CLAUDE_EFFORT`), **MCP** (stdio & Streamable HTTP), **Plan Mode**, **Two-level `stale_read`**, and **Compaction Circuit Breakers**.

---

## Quick Start

Download the binary for your platform together with `SHA256SUMS.txt` from [GitHub Releases](https://github.com/takagisangmie/slim-cc/releases).

| Platform | CPU | Release Asset | Size (`v2.1.348-slim.2`) |
|---|---|---|---:|
| Windows | x64 | `slim-cc-windows-amd64.exe` | 86.95 MiB |
| macOS | Apple Silicon | `slim-cc-darwin-arm64` | 116.30 MiB |
| macOS | Intel | `slim-cc-darwin-amd64` | 120.21 MiB |
| Linux | x64 | `slim-cc-linux-amd64` | 121.19 MiB |
| Linux | ARM64 | `slim-cc-linux-arm64` | 117.88 MiB |

### macOS and Linux

Linux builds target glibc compatible with the bundled Node 24 runtime. macOS builds carry an ad-hoc signature and are not notarized.

```sh
(
  set -eu
  case "$(uname -m)" in
    x86_64) arch=amd64 ;;
    arm64|aarch64) arch=arm64 ;;
    *) echo 'Unsupported architecture' >&2; exit 1 ;;
  esac
  case "$(uname -s)" in
    Darwin) app=slim-cc-darwin-$arch
      grep "  $app$" SHA256SUMS.txt | shasum -a 256 -c - ;;
    Linux) app=slim-cc-linux-$arch
      grep "  $app$" SHA256SUMS.txt | sha256sum -c - ;;
    *) echo 'Unsupported operating system' >&2; exit 1 ;;
  esac
  chmod 0755 "$app"
  "./$app" --version
  "./$app" doctor
)
```

### Windows

```powershell
Get-FileHash -Algorithm SHA256 .\slim-cc-windows-amd64.exe
.\slim-cc-windows-amd64.exe --version
.\slim-cc-windows-amd64.exe doctor
.\slim-cc-windows-amd64.exe auth status
```

### API Keys & Sessions

Run from a trusted project directory (examples assume `slim-cc` is on your `PATH` and an API key is set via `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `DEEPSEEK_API_KEY`):

```sh
slim-cc auth login --provider openai --base-url https://api.deepseek.com --model deepseek-chat
slim-cc auth status
slim-cc skills
slim-cc -p "Inspect the repo structure and run tests"
slim-cc -w -p "Refactor module X in an isolated worktree"
slim-cc
```

`auth login` writes `.clone/auth.json` (workspace) or `~/.claude-clone/auth.json` (`--global`). Unix enforces mode `0600`; Windows relies on user directory ACLs. Use `auth logout` with the same scope to remove saved credentials.

---

## Build & Verify from Source

Build on the target OS with native **Node.js 24.18.0+** (zero `npm install`):

| Build Host | Build-Time Tools |
|---|---|
| Windows x64 | Python 3 standard library (`scripts/sea-resource.py`; override via `PYTHON`) |
| Linux x64 / ARM64 | `postject` on PATH or `npx --yes postject@1.0.0-alpha.6` |
| macOS Intel / Apple Silicon | `postject` + `codesign` |

```sh
node scripts/build-sea.mjs
node --test tests/layer1.test.ts
node --test tests/standalone.test.ts
```

Use `node scripts/build-sea.mjs --out PATH` to write only to a custom path. [GitHub Actions](.github/workflows/ci-release.yml) builds and runs the full test suite natively on all five targets and publishes tagged `v*` releases automatically.

---

## Versioning & Disclaimer

- **Versioning**: `<upstream-version>-slim.<patch>` (e.g., `2.1.348-slim.2` tracks upstream `2.1.348`).
- **Disclaimer**: Independent clean-room implementation for research and local API-key usage. **Not affiliated with, endorsed by, or sponsored by Anthropic.** No proprietary binaries, source code, or prompts from any commercial product are included. Licensed under [MIT](LICENSE); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
