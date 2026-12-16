# slim-cc

**slim-cc 2.1.348-slim.2** is a clean-room coding CLI for Windows x64, macOS on Apple silicon and Intel, and Linux on x64 and ARM64. It tracks upstream `2.1.348` and runs from one executable with no npm runtime dependencies.

> The Windows x64 build is about 88.3 MiB. Each platform bundles its own Node.js runtime.
>
> Projects in the `slim-*` clean-room coding agent family
> - **[`takagisangmie/slim-cc`](https://github.com/takagisangmie/slim-cc)** (`2.1.348-slim.2`, 88.3 MiB — Node 24 SEA · Skills · Custom Subagents · Hooks · Worktree)
> - **[`takagisangmie/slim-agy`](https://github.com/takagisangmie/slim-agy)** (`1.5.31-slim.1`, 23.6 MiB — Go PE Overlay + Python 3.13.3 + `rg` · Cascade · Swarm · `update_steps` · ACP)
> - **[`takagisangmie/slim-cdx`](https://github.com/takagisangmie/slim-cdx)** (`0.177.4-slim.1`, 11.2 MiB — Go PE Overlay + `rg` · 42× smaller · Responses/Chat/Messages · `apply_patch`)

---

## Highlights / 核心特性

- **Direct API Key Access (Dual Protocol / 双协议直连)**
  - **Anthropic Messages API** (`/v1/messages`, `x-api-key`) & **OpenAI Chat Completions API** (`/v1/chat/completions`, `Authorization: Bearer`, works out of the box with OpenAI, DeepSeek, OpenRouter, Ollama, vLLM).
  - Precedence: CLI flags (`--provider`, `--api-key`, `--base-url`, `--model`) → Environment variables (`ANTHROPIC_*`, `OPENAI_*`, `DEEPSEEK_API_KEY`, `CLAUDE_PROVIDER`) → Persisted auth (`auth login [--global]` / `/login` / `/config`).
  - Dynamic secret redaction across output, logs, hooks, and telemetry.
- **Single executable / 单文件运行**
  - Node 24 SEA embeds all 20 TypeScript modules and 6 prompt resources. Running the CLI does not require a separate Node.js, npm, Python, or Git installation.
  - On Linux and macOS, the Bash tool uses `/bin/bash` or falls back to `/bin/sh` with POSIX syntax. The PowerShell tool requires `pwsh` on these systems. On Windows the PowerShell tool tries `pwsh`, Windows PowerShell 5.1, then `cmd.exe`. The Bash tool on Windows needs a compatible Bash installation.
  - Worktree isolation falls back to a filtered directory copy if Git is unavailable. External tools, hooks and MCP servers still require their own executables.
- **Full Agent Harness (`2.1.348` feature alignment)**
  - **Agent Skills**: progressive discovery from `.claude/skills/*/SKILL.md`, `~/.claude/skills/*/SKILL.md`, and `.claude/commands/*.md`, on-demand `Skill` tool & `/<skill>` invocation with `${CLAUDE_SKILL_DIR}` and `$ARGUMENTS`.
  - **File-based Custom Subagents**: `.claude/agents/*.md`, `~/.claude/agents/*.md`, and `--agents JSON` supporting `tools`, `model`, `effort`, `isolation: "worktree"`, `background: true`, and independent `autoCompactWindow`.
  - **Session `--worktree` / `-w`** with `head`/`fresh` baseRef, **Extended Hooks** (`PreToolUse`, `PostToolUse`, `PostToolBatch`, `UserPromptSubmit`, `WorktreeCreate`, `WorktreeRemove`, `PreModelSwitch`, `ConfigChange`, `Stop`, plus **HTTP Hooks** & `CLAUDE_EFFORT`), **MCP** (stdio & Streamable HTTP), **Plan Mode**, **Two-level `stale_read`**, and **Compaction Circuit Breakers**.

---

## Quick Start / 快速开始

Choose the matching asset and `SHA256SUMS.txt` from the same [GitHub Release](https://github.com/takagisangmie/slim-cc/releases). The local Windows alias `bin/slim-cc.exe` is for compatibility and is omitted from releases.

| System / 系统 | CPU | Release asset / 下载文件 |
|---|---|---|
| Windows | x64 | `slim-cc-windows-amd64.exe` |
| macOS | Apple silicon | `slim-cc-darwin-arm64` |
| macOS | Intel | `slim-cc-darwin-amd64` |
| Linux | x64 | `slim-cc-linux-amd64` |
| Linux | ARM64 | `slim-cc-linux-arm64` |

### Windows

Compare the printed hash with the matching line in `SHA256SUMS.txt` before launching the executable.

```powershell
Get-FileHash -Algorithm SHA256 .\slim-cc-windows-amd64.exe
.\slim-cc-windows-amd64.exe --version
.\slim-cc-windows-amd64.exe doctor
.\slim-cc-windows-amd64.exe auth status
```

### macOS and Linux

Run the following in the download directory. The check uses only the line for the current architecture. Linux builds target a glibc environment compatible with the bundled Node runtime. macOS builds use an ad hoc signature and are not notarized.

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

### API keys and sessions / 认证与会话

Run these commands from a trusted project directory. The examples assume the executable is on your PATH as `slim-cc` and a key is already set in `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `DEEPSEEK_API_KEY`. Use the full path to the downloaded executable if you prefer.

```sh
slim-cc auth status
slim-cc skills
slim-cc -p "Inspect the repo structure and run tests"
slim-cc -w -p "Refactor module X in an isolated worktree"
slim-cc
```

To persist credentials, run `slim-cc auth login` with the key in the environment. Use `--global` to save to `~/.claude-clone/auth.json` instead of the workspace file `.clone/auth.json`. These files contain plaintext credentials. On Unix the files use mode `0600` and the user directory comes from `$HOME`. On Windows directory ACLs control access. Use `auth logout` with the same scope to remove a saved login.

---

## Build & Verify from Source / 从源码构建与验证

Build on the target OS with a native **Node.js 24.18.0 or later 24.x** for its CPU. The executable embeds the running Node binary. There is no project `npm install` step.

| Build host | Build-time tools |
|---|---|
| Windows x64 | Python 3 standard library for `scripts/sea-resource.py`. Set `PYTHON` to override `python.exe`. Layer 1 tests also exercise Bash. |
| Linux x64 / ARM64 | `postject` on PATH or `npx --yes postject@1.0.0-alpha.6` |
| macOS Intel / Apple silicon | Same injector as Linux, plus `codesign` to remove the original signature and sign and verify the finished binary |

The npx fallback may require network access. Tests use local mock services. Run the default build before the standalone suite.

```sh
node scripts/build-sea.mjs
node --test tests/layer1.test.ts
node --test tests/standalone.test.ts
```

Default output goes to `bin/` with the release filename above. Windows also writes `bin/slim-cc.exe`. Use `node scripts/build-sea.mjs --out PATH` to write only to a custom file, for example `--out ./bin/custom/slim-cc.exe` on Windows or `--out ./bin/custom/slim-cc` on Unix. Relative paths resolve from the invoking directory. Unix builds set executable mode `0755`.

[CI](.github/workflows/ci-release.yml) builds and tests all five native targets on pull requests, pushes to main and `v*` tags. Each Unix runner also invokes `--version`, `--help` and `doctor`. For a tag, the release job waits for the entire matrix, checks that all five expected files are present, generates and verifies one `SHA256SUMS.txt`, and uploads the five executables and manifest together.

---

## Versioning & Disclaimer / 版本规范与免责声明

- **Versioning**: `<upstream-version>-slim.<patch>` (e.g., `2.1.348-slim.2` tracks upstream `2.1.348`).
- **Disclaimer**: This is an independent clean-room implementation created for research and local API-key usage. It is **not affiliated with, endorsed by, or sponsored by Anthropic**. No proprietary binaries, source code, or prompts from any commercial product are included. Licensed under [MIT](LICENSE); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
