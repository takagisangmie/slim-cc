# slim-cc

[English](README.md) | [Simplified Chinese](README.zh-CN.md)

**`slim-cc` (`2.1.358-slim.1`)** is a zero-dependency, zero-telemetry, API-key-native, single-file clean-room coding CLI for **Windows x64**, **macOS (Apple Silicon & Intel)**, and **Linux (x64 & ARM64)** tracking upstream `2.1.358`.

> Part of the `slim-*` clean-room coding agent family
> - **[`takagisangmie/slim-cc`](https://github.com/takagisangmie/slim-cc)** (`2.1.358-slim.1` · Node 24 SEA · Zero Telemetry · Agent Teams · Plugins · Cron · LSP · Skills · Hooks · Worktree)
> - **[`takagisangmie/slim-agy`](https://github.com/takagisangmie/slim-agy)** (`1.5.32-slim.6` · Go + Windows Python 3.13.3/`rg` · Zero Telemetry · Cascade · Swarm · `update_steps` · ACP)
> - **[`takagisangmie/slim-cdx`](https://github.com/takagisangmie/slim-cdx)** (`0.178.0-slim.5` · Go + Windows `rg` · Zero Telemetry · 42× smaller · Responses/Chat/Messages · `apply_patch`)

---

## Highlights

- **Direct API Key Access (Multi-Protocol)**
  - **Anthropic Messages API** (`/v1/messages`, `x-api-key`), **OpenAI Chat Completions API** (`/v1/chat/completions`, `Authorization: Bearer` — works out of the box with OpenAI, DeepSeek, OpenRouter, Ollama, and vLLM), and **OpenAI Responses API** (`/v1/responses`, `Authorization: Bearer`).
  - Settings are applied in descending order of priority, from CLI flags (`--provider`, `--api-key`, `--base-url`, `--model`) to environment variables (`ANTHROPIC_*`, `OPENAI_*`, `DEEPSEEK_API_KEY`, `CLAUDE_PROVIDER`) to saved profiles (`auth login [--global]` / `/login` / `/config`).
  - Dynamic secret redaction across CLI output, streams, logs, and hooks. **Zero telemetry**: all OTLP/telemetry export code is removed and no data is ever sent to vendor servers.
- **Single-File Cross-Platform Executable**
  - Node 24 SEA bundles all TypeScript modules and 6 prompt resources into one executable with zero npm runtime dependencies.
  - On **Linux and macOS**, the `Bash` tool uses `/bin/bash` (falling back to `/bin/sh`) and cleans up process groups via `-pid`. `PowerShell` requires `pwsh`.
  - On **Windows**, the `PowerShell` tool falls back `pwsh` → built-in Windows PowerShell 5.1 (UTF-8) → `cmd.exe`. `Bash` requires a compatible Git Bash installation.
  - Worktree isolation automatically falls back to a filtered directory copy (`dircopy`) when Git is unavailable.
- **Full Agent Harness (`2.1.358` feature alignment)**
  - **Agent skills** are discovered progressively from `.claude/skills/*/SKILL.md`, `~/.claude/skills/*/SKILL.md`, and `.claude/commands/*.md`, on-demand `Skill` tool and `/<skill>` invocation with `${CLAUDE_SKILL_DIR}` and `$ARGUMENTS`.
  - **Custom subagents** in `.claude/agents/*.md`, `~/.claude/agents/*.md`, and `--agents JSON` support `tools`, `model`, `effort`, `isolation: "worktree"`, `background: true`, and independent `autoCompactWindow`.
  - **Agent teams & collaboration**: `TeamCreate`, `TeamDelete`, `ListAgents`, persistent background teammates (`Agent` with `name` + `team_name`), JSONL inbox mailboxes (`SendMessage` to teammate, `team-lead`, or `*` broadcast), `TeammateIdle` hooks, `--teammate-mode`, and `TaskStop` for active teammates.
  - **Plugins, Scheduling & Local LSP**: local plugin bundles (`.claude-plugin/plugin.json`, `commands/`, `skills/`, `agents/`, `hooks/hooks.json`, `.mcp.json`, `.lsp.json`) via `--plugin-dir`, `slim-cc plugin ...`, and `/plugin` / `/reload-plugins`; 5-field cron & `/loop` / `/schedule` (`CronCreate`, `CronList`, `CronDelete`, `ScheduleWakeup`, durable `.claude/scheduled_tasks.json`); stdio JSON-RPC `LSP` client (`goToDefinition`, `findReferences`, `hover`, `documentSymbol`, `workspaceSymbol`, `goToImplementation`, `prepareCallHierarchy`, `incomingCalls`, `outgoingCalls`, undeferred with `ENABLE_LSP_TOOL=1`).
  - **Built-in skills & full REPL**: `/review`, `/security-review`, `/simplify`, `/verify`, `/batch`, `/debug`, `/doctor`, `/stats`, `/effort` (`low|medium|high|xhigh|max`), `/fast`, `/allowed-tools`, `/autocompact`, `/add-dir`, `/cd`, `/rename`, `/resume`, `/copy`, `/todos`, `/tasks`, `/btw`, `/theme`, `/vim`, plus CLI subcommands `mcp serve`, `mcp reset-project-choices`, and `purge`.
  - **Session `--worktree` / `-w`** with `head`/`fresh` baseRef, `EnterWorktree`/`ExitWorktree`, `NotebookEdit`, **Extended Hooks** (`PreToolUse`, `PostToolUse`, `PostToolBatch`, `UserPromptSubmit`, `InstructionsLoaded`, `DirectoryAdded`, `TaskCreated`, `TaskCompleted`, `PermissionDenied`, `TeammateIdle`, `CwdChanged`, `WorktreeCreate`, `WorktreeRemove`, `PreModelSwitch`, `PostModelSwitch`, `ConfigChange`, `Stop`, `StopFailure`, `Interrupt`, `SessionEnd`, plus **HTTP Hooks** and `CLAUDE_EFFORT`), **MCP** (stdio, Streamable HTTP & resource tools), **Plan Mode**, **Two-level `stale_read`**, and **Compaction Circuit Breakers** (with reactive overflow compaction and `DISABLE_COMPACT`/`DISABLE_AUTO_COMPACT`).

---

## Working in a project

Use trusted projects. Command hooks and MCP servers can run local programs. The CLI loads supported settings in order from `~/.claude-code-clone/settings.json`, `~/.claude/settings.json`, `.clone/settings.json`, `.claude/settings.json`, then `.claude/settings.local.json`. Explicit settings and flags take priority. Permission lists and hooks accumulate. Project settings cannot redirect your model API key. Define project servers under `mcpServers` in `.mcp.json`. Legacy `.clone/mcp.json` entries still work.

At startup the agent captures the directory, OS, shell, Git branch and short status when available. It loads global and project `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md`, rules, and `~/.claude/projects/<project-slug>/memory/MEMORY.md`. The slug replaces non-alphanumeric path characters with hyphens. Use `/memory` to inspect sources. Start a new session to refresh the snapshot. Project instructions stop at the nearest Git root. Outside Git, only the working directory and global sources apply. Each session advertises 12 or 13 core tools based on which shells are available at startup. Set `CLAUDE_CODE_GIT_BASH_PATH` to a working Git Bash executable to enable it on Windows. Use `ToolSearch` to add deferred tools when needed.

| Interactive input | Effect |
|---|---|
| `/init`, `/memory` | Create a starter guide without replacing an existing file, or show loaded instructions and memory. |
| `@src/cart.js`, `@"file name"`, `!echo hello` | Attach a numbered text file or run a local shell command through the tool permission checks. |
| `/diff`, `/rewind [N]` | Preview tracked changes or undo the last N turns (default one), including message history and disk changes from Write and Edit. A new file is removed. External edits block restoration. Shell commands and independent child sessions are outside the checkpoint. |
| `/clear`, `/compact [focus]` | Clear this conversation and its checkpoints without changing files, or summarize it with an optional focus. |
| `/cost`, `/mcp`, `/hooks`, `/agents`, `/skills` | Inspect token use, cache hit rate and estimated cost, or list available integrations. Prices depend on the provider. |
| `/review changes` | Load a user or project `.claude/commands/review.md` and substitute `changes` for `$ARGUMENTS`. |

### Interactive Windows sessions

Run `slim-cc.exe` in Command Prompt or PowerShell. Chinese consoles can stay on code page 936. Set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` before launch, then check the active provider with `/config`. The optional `/login KEY` command saves project credentials in `.clone/auth.json`.

- Press Enter after pasting multiple lines. Use Up and Down to recall a prompt and restore your draft. Tab completes slash commands and file paths starting with `@`.
- Use `/copy` for the last reply or `/copy 2` for the previous one. Windows sends UTF-16LE to `clip.exe` to preserve Chinese text on code page 936. When available, Windows PowerShell checks for and removes a leading encoding marker left by `clip.exe`.
- Use `/mode plan` for read-only work and `/permissions default` to switch back. Ctrl+C interrupts a running command or response. At an idle prompt, press Ctrl+C twice or type `/exit` to quit.

### Local changes in 2.1.358-slim.1

- On the Anthropic protocol, `sonnet` and `opus` select Claude 5.6 at medium effort by default. Keep a specific ID or set `ANTHROPIC_DEFAULT_SONNET_MODEL` or `ANTHROPIC_DEFAULT_OPUS_MODEL` for an older gateway. Skills can select an allowed 5.5 model for a single turn. Use `/claude-api` for migration help.
- Press Shift+Up/Down or Ctrl+X followed by = or - to change effort. Use Ctrl+X then Ctrl+K to stop active and queued agents. `/goal` accepts up to 8,000 characters. `/goal clear` removes it. Use `/code-review --base main` to review changes from the common ancestor to your current HEAD.
- `/doctor prompt-audit` scans instructions and saved memories for writing rules that can hurt readability. Startup and `/status` warn if a memory file exceeds the first 200 lines or 25,000 UTF-8 bytes. A second terminal opening the same session warns that live changes are separate. The last writer owns scheduled prompts.
- `mcp_tool` hooks can retry once on disconnect or expiry. Use idempotent hook tools and `"onFailure":"block"` if a missing verdict must prevent the action. Ordinary MCP writes are never automatically replayed. Use `--init-only` to run Setup hooks locally.
- Image errors preserve valid attachments where possible. A model that rejects image input receives a text-only retry. Filtering a structured answer now fails explicitly. Windows long shell scripts use standard input. Interrupted searches report partial results, and failed saves preserve the previous file.
- The [upstream comparison](UPSTREAM-358.md) covers 2.1.354 through 2.1.358, including scoped Windows Git Bash target checks. Cloud accounts, remote execution, hosted connectors, telemetry, vendor installers and graphical clients remain outside this local build.

### Local workflows in 2.1.358-slim.1

Every Anthropic Messages, OpenAI Chat Completions and OpenAI Responses request sends `X-Claude-Code-Session-Id` to the configured model endpoint. Gateways such as Command Code can group turns, tool calls, retries, summaries, `/btw` questions and subagents by conversation. The header uses the ID shown by `/status`. `--continue` and `--resume` reuse it. A new conversation, `/fork`, `/new` or `/clear` gets a new ID. With persistence enabled, you can resume the previous conversation by ID after clearing.

- Use `/diff` to see changes grouped by repository. It checks the working directory, direct child repositories and roots from `--add-dir` or `/add-dir`. It includes staged and unstaged patches and lists untracked files. Session checkpoints remain available without Git.
- Run `/code-review --stack` on the top branch. The CLI finds named local branch tips along the first-parent history, uses an existing local default-branch reference when available, and groups the review by branch. Git discovery stays local. Patches go to the model you configured. Nothing is posted to a pull request.
- In `permissions.deny` or `permissions.ask`, use a named argument such as `mcp__github__create_pull_request(repo:acme*)`. The pattern matches the whole value. `*` spans slashes and `?` matches one character. Deny rules take priority. During an approval, press **Ctrl+X, then D** to decline and let the model continue.
- Use `skills` or `/skills` to list skills from configured MCP servers advertising the Skills extension. Invoke `/docs:howto report.md` or the `Skill` tool. The CLI fetches the body on demand, checks the entry file against any supplied manifest, and excludes app-only tools from model discovery. Trust the server before using its instructions.
- In `-p --output-format json`, unconsumed background commands and agents can trigger follow-up turns. The final answer stays in `result`. When earlier answers exist, `earlier_results` contains them as strings, oldest first. The default background wait is 600,000 ms after outstanding wakeups expire. Adjust it with `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`.
- `doctor` and `/doctor` report the effective sandbox state, Windows paths on POSIX, and managed overrides. Invalid managed sandbox values are ignored. For local policy tests, `CLAUDE_CODE_MANAGED_SETTINGS_PATH` selects a file when no system policy file exists. Startup warns if `CLAUDE_CONFIG_DIR` begins with a literal tilde. After a directory moves or is replaced, use `/cd` to select the intended directory before launching a subagent.

### Terminal and session controls

- Use `/help` for local commands and keys. Tab completes commands and project `@paths`. Paste multiple lines in a bracketed-paste terminal and press Enter once. Pipes still submit one line per turn. ↑ and ↓ navigate up to 200 entries and restore the draft. Login, configuration, approval and detected secret inputs stay out of this in-memory recall list.
- Unknown slash commands stay local. Use `say /example` to submit the text. `/history` previews recent prompts. `/export notes.md` or `/export notes.json` creates a new redacted transcript of visible messages in the project. Review it before sharing.
- History, checkpoints and tool logs live in `~/.claude-clone/projects/<id>/`. The ID is the first 16 hex digits of the canonical working directory’s SHA-256. Normal runs create no project settings directories. Resuming a legacy `.clone/` session copies its log to the user directory. `purge` targets the new state for the selected project and leaves settings and kept worktrees intact.
- Compaction keeps the active system prompt and tool definitions unchanged. The summary instruction goes at the end of the conversation. Tool calls in a summary are discarded.
- Run `slim-cc sessions list` to find IDs, then `--continue` or `--resume ID`. Add `--fork-session` to branch, or use `/fork` and `/branches` in the REPL. The startup summary on stderr shows the restored model and mode, overrides and the need to Read files again. Explicit model and mode flags take precedence. Plan remains read-only until `/permissions default` or an approved `ExitPlanMode`. Elevated modes and temporary approvals require fresh consent.
- At an approval prompt, choose `y` once, `s` for the same tool and exact input this session when offered, `e` to replace the JSON and review again, or `n reason` to return feedback. Repeated identical calls trigger warnings at 3 and 8 and stop after 12 without progress. Changing task results reset the count.
- Use `/mcp resources [server]`, `/mcp read server URI` and `/mcp prompts [server]` to browse configured servers. A closed stdio channel fails pending requests immediately. The next call reconnects and refreshes tools without replaying the interrupted operation.

Grep defaults to `files_with_matches`. Choose `output_mode` of `content` or `count`, set `type` to filter extensions, and use `-n` or `multiline` for line numbers or cross-line matches. Foreground shell commands default to 120 seconds, capped at 600 seconds. Background commands default to 30 minutes, capped at two hours. Previews default to 30,000 characters, capped at 150,000. Use `TaskOutput` to poll background output or `TaskStop` to stop it. Oversized logs include a full file path.

Tool hooks accept regular expression matchers on `PreToolUse`, `PostToolUse` and `PostToolUseFailure`. Exit code 2 blocks the action and returns stderr. JSON output can include `hookSpecificOutput` with `permissionDecision` (`allow`, `ask`, `deny`), `permissionDecisionReason`, `updatedInput` and `additionalContext`. Updated arguments pass schema and permission checks again.

## Images, web pages and structured answers

- Use `@screenshot.png` or ask the agent to `Read` a PNG, JPEG, GIF or WebP image up to 5 MiB. The client checks the extension and signature. The configured model receives the image in its native request format. History and progress logs omit image bytes, so reattach images after resuming a session.
- Discover `WebFetch` with `ToolSearch`. It uses tool permissions, accepts public HTTP and HTTPS destinations, checks DNS answers, pins the selected address and rejects redirects. Optional `allowedDomains` and `deniedDomains` further restrict destinations. It extracts readable HTML text with default limits of 15 seconds, 512 KiB and 30,000 characters. Treat page content as untrusted.
- Use `--effort low|medium|high|max` or `CLAUDE_EFFORT` to request reasoning effort. When unspecified the client omits that field. For example, run `slim-cc -p --effort high --json-schema result.json "Summarize the tests"`. The schema can also be inline JSON. The client requests one correction if validation fails, then exits nonzero on a second failure. JSON output includes `structured_output`. The built-in validator covers objects, arrays, primitives, common bounds, patterns, enums, alternatives and local references. Unsupported keywords produce an error.
- Interactive terminals color tool progress and diffs. Set `NO_COLOR` to disable coloring. Pipes and JSON output stay plain. Ctrl+C interrupts the active request or foreground command. Press Ctrl+C twice at an idle prompt or type `/exit` to quit.

## Output limits and prompt caching in 2.1.358-slim.1

All three protocols default to a **500,000-token context window** (overridable via `--context-window N` or `CLAUDE_CONTEXT_WINDOW`) and **131,072 output tokens** per model turn. Choose a positive integer within your model's output limit. The CLI flag `--max-tokens 20000` takes precedence over `CLAUDE_MAX_TOKENS`, followed by the `maxTokens` field in `--settings` (for example, `{"maxTokens":20000}`).

Anthropic, Chat Completions and Responses allow **10 minutes of inactivity** (`600000` ms) before the first protocol event and between events. Active generations can run longer. Heartbeat comments and ping frames do not extend the timer. Set `CLAUDE_HTTP_TIMEOUT_MS=900000` for 15 minutes of inactivity. An explicit `timeout` in `--settings` takes precedence. Invalid values outside the integer range 1–2,147,483,647 ms fall back to 10 minutes.

Transient errors and interrupted streams share up to three retries with exponential backoff. Use `--settings '{"retries":0}'` to disable retries. A streaming request stays streaming on retry. JSON responses are still accepted. Cancellation and non-replayable errors stop immediately.

When output runs out mid-call, the agent keeps complete calls and returns a tool error for incomplete arguments so the model can retry the unfinished work in smaller batches. If the model runs out of tokens without calling a tool, the agent keeps the partial reply and requests up to two continuations per user prompt. A third cutoff without a tool call returns `max_tokens_truncated` and a nonzero exit code. Continuations count toward the turn and cost limits.

Anthropic requests use up to three ephemeral cache breakpoints on the fixed system prompt, the last tool definition and the last non-thinking block of the latest user message. The user breakpoint moves with each request and stays out of saved history.

## Agent features

- A session shares **64 concurrent background subagents** across all levels, or **32** on hosts with 4 GiB of memory or less. Set `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` to a positive integer to override the default. Excess background agents queue in submission order. Nested requests that would wait on their parent and permanent team members can still encounter a capacity error. A subagent can use `TaskStop` with the task ID it received when it started a background agent.
- A skill with `context: fork` runs in a separate conversation. Both `/skill-name args` and the `Skill` tool return the child’s final answer. The child inherits the parent’s permission restrictions. Use `--add-dir PATH` or `permissions.additionalDirectories` to discover skills and agents in additional trusted projects.
- MCP skips individual malformed tool definitions and reports `mcp_warning`. Notifications from stdio, HTTP response streams and the server’s SSE endpoint appear as `mcp_notification` events. The next model request receives queued notifications as untrusted data. Set `"subscribe": false` on an HTTP server to disable its separate GET stream.
- With `--input-format stream-json`, a user frame or its message can include `"attachments":[{"type":"image","path":"preview.png"}]`. The `UserPromptSubmit` hook receives file or image metadata without embedded bytes.
- Bash permission matching ignores literal text in quoted `cat` heredocs. Output redirections, following commands, interpreter input and unquoted expansions still receive review.

To recover corrupted JSON, set `CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP=1` before launch. A valid adjacent `.bak` file can restore a settings file passed to `--settings`, `.clone/mcp.json`, or a workspace or user authentication file. For example, `.clone/auth.json.bak` can restore `.clone/auth.json`. Recovery leaves the backup in place. Protect authentication backups like the original credentials.

## Quick Start

Download the binary for your platform together with `SHA256SUMS.txt` from [GitHub Releases](https://github.com/takagisangmie/slim-cc/releases).

| Platform | CPU | Release Asset |
|---|---|---|
| Windows | x64 | `slim-cc-windows-amd64.exe` |
| macOS | Apple Silicon | `slim-cc-darwin-arm64` |
| macOS | Intel | `slim-cc-darwin-amd64` |
| Linux | x64 | `slim-cc-linux-amd64` |
| Linux | ARM64 | `slim-cc-linux-arm64` |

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

`auth login` writes `.clone/auth.json` (workspace) or `~/.claude-clone/auth.json` (`--global`). Unix enforces mode `0600`. Windows relies on user directory ACLs. Use `auth logout` with the same scope to remove saved credentials.

---

## Build & Verify from Source

Build on the target OS with native **Node.js 24.18.0+** (zero `npm install`):

| Build Host | Build-Time Tools |
|---|---|
| Windows x64 | Python 3 standard library (`scripts/sea-resource.py`, override via `PYTHON`) |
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

- **Versions** follow `<upstream-version>-slim.<patch>` (e.g., `2.1.358-slim.1` tracks upstream `2.1.358`).
- **Disclaimer**. This is an independent clean-room implementation for research and local API-key usage. **Not affiliated with, endorsed by, or sponsored by Anthropic.** No proprietary binaries, source code, or prompts from any commercial product are included. Licensed under [MIT](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
