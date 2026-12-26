# Local compatibility review for slim-cc 2.1.358-slim.1

## Evidence and limits

The comparison used the [official release history](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md) and the [npm registry metadata](https://registry.npmjs.org/@anthropic-ai%2fclaude-code) for the six versions below. Each archive passed its registry SHA-512 integrity check before inspection. The comparison used extracted files in an isolated scratch directory. No upstream installer or CLI was run and no upstream prompts or executable code were incorporated.

| Package | Archive bytes | SHA-256 of npm tarball |
| --- | ---: | --- |
| 2.1.353 | 33,093 | `ec5d01b5f1b80cc6870b84966425a7a8e5b779d76bd59ed0564d665c1ae29316` |
| 2.1.354 | 33,179 | `c2b236b9decd5f153e98393d081f5f649858dda89f6ec3ba86f2f78f2deb5a33` |
| 2.1.355 | 33,179 | `77a3c4d6ec1a97b07715c33951cccd701dd281c4da5cdddc2d5baa63f8b7664e` |
| 2.1.356 | 33,179 | `072cfd475c6704edab70796816a6a491138ee901d2d2e7103d24aba7d8d056f9` |
| 2.1.357 | 33,179 | `b41e16ceaeacf3b13334d950be532c8da37cb927f481004c0cf0105d2ac045c9` |
| 2.1.358 | 33,179 | `8c491c68645552103b19e25fd00d91250093c1b658503db0d6de2b71d83004ae` |

The package contains launch and installation scripts, a small executable placeholder, metadata, documentation and SDK type declarations. The native implementation ships separately. Only the package metadata and `sdk-tools.d.ts` changed across the range. The declarations added partial-search indicators and wakeup ownership information in 2.1.354 and stayed byte-identical through 2.1.358. The public entries for 2.1.355, 2.1.356 and 2.1.357 give no individually identifiable fixes. The local changes below therefore track observable contracts and release notes. There is no claim of equivalence to undisclosed native changes.

## Local changes derived from 2.1.354

| Area | Behavior in this build |
| --- | --- |
| Model selection | Anthropic Sonnet and Opus aliases resolve at request time to 5.6 with medium effort and model-specific cost estimates. Model IDs, family environment pins and older available family versions are respected. Skills have turn-local overrides. Prompt hooks can follow configured fallback models. Fast mode is included for Opus while enabled. The local `/claude-api` skill covers migration without installing software. |
| Requests and replies | Anthropic extra-body handling accepts thinking and inference geography only. Incompatible Sonnet 5.6 thinking modes produce an actionable error. Uppercase end-of-turn is normalized. Refused or filtered answers cannot produce successful structured output. A tools-restricted named agent still validates its schema. |
| Images and compaction | PNG chunks, checksums and compressed payloads are validated. A bad attachment can be skipped individually. A gateway rejecting images triggers a text-only retry for that model, including summaries. The stored messages and the static system and tools prefix stay intact. |
| Local interaction | Shift+Up/Down and Ctrl+X followed by = or - adjust effort. Ctrl+X then Ctrl+K stops workers and cancels queued starts. Queued input retains separate history entries. `/new` rotates conversation identity, `/permissions` exposes rules, and `/rewind` preserves the current mode unless returning to a plan checkpoint. `/code-review --base` sends the current branch patch since its merge base. |
| Goals, instructions and memory | Goals accept 8,000 Unicode characters, survive resume, stop at a turn limit and can be cleared manually or by a completion statement. No automatic restart after interruption. Memory loads at most 200 lines and 25,000 UTF-8 bytes per index, with warnings. `/doctor prompt-audit` checks memory and instructions. Standalone Markdown imports are bounded, cycle-checked and subject to Read policy after canonicalization. |
| Sessions and background work | A second terminal receives an advisory warning. The last participating writer owns reminders. Timers reset on switches. Standalone wakeups can keep headless runs open, while completed work cancels fallback wakeups. An interrupted wait retains the initial answer. Headless child results also drain in text and stream modes. Excess ordinary background agents queue in order, with cancellation. A saturated nested worker or permanent teammate can still receive a capacity error to avoid deadlock. Read-only auto-mode forks omit parent messages. |
| Hooks and MCP | Setup, SessionStart, directory and file hooks work without session-directory writes. An MCP hook retries a lost or expired connection once and honors `onFailure: "block"`. HTML responses produce endpoint and credential guidance. Ordinary MCP writes retain their no-replay behavior. Malformed named rules and literal `Write(path)` patterns produce warnings. A failed tool remains an error. Structured child results are kept out of SubagentStop payloads. |
| Files and tools | Writes use a flushed, size-checked sibling file and rename. Checkpoints publish after successful replacement. Git probes and cleanup tolerate transient errors. Search applies relative Read rules per path and reports timeout or interruption. Windows long Bash and PowerShell scripts travel on stdin. NUL output is escaped. Failed log persistence reports truncation. Ephemeral background logs are removed at shutdown and foreground logs remain readable. Wayland requests UTF-8 text. Module commands can load system-owned shell initialization. |
| Trust and certificates | Sandboxed shell commands with `sandbox.filesystem.ask` require approval before launch. The local backend has no per-open kernel broker, so this check is deliberately conservative. Unsupported runners stay blocked. Native Node trust defaults remain in effect unless `CLAUDE_CODE_CERT_STORE=system` selects the system store. |

## Windows adjustment derived from 2.1.358

Auto mode recognizes a literal Git Bash change into `out`, `build`, `dist` or `target` followed by a wildcard recursive removal. It checks the real directory, file entries and applicable permission rules. Automatic handling requires an ignored directory without tracked content or an explicit matching allow rule. Links, nested directories, hidden or option-like entries and uncertain targets retain review. Tests only evaluate the permission decision and verify the fixture is unchanged.

## Scope and deliberate differences

- The local design retains independent API keys for Anthropic Messages, OpenAI Chat and OpenAI Responses, a 500,000-token window, 131,072-token output budget, stable conversation headers, resettable 600-second idle detection, bounded streaming retries, three Anthropic cache markers and home-scoped storage. No account migration, telemetry, model-provider login or vendor calls were introduced.
- Hosted accounts, enterprise entitlements, managed-cloud refresh, provider-specific routing and billing, Chrome and hosted connectors, remote sessions, runners, Desktop, IDE panels, graphical fullscreen features, automatic npm updates, upstream plugin installation and native agent-daemon commands are outside this CLI. The local terminal, local plugin directories, direct MCP transports and selected sandbox backend remain the supported surfaces.
- Local safeguards continue to restrict out-of-workspace links and configuration paths. Use an explicitly trusted additional directory for external Markdown. The client does not automatically trust a network share, open a link outside its allowed roots or install the ant CLI. Foreground shell output is passed through without additional grep filtering. Usage is counted from completed model responses rather than a historical account database.
- Tests use local protocol fixtures, disposable homes and Windows pseudoconsoles. The Windows clipboard test substitutes a private executable that captures bytes. It verifies the BOM and exact UTF-16LE text without contacting the desktop clipboard. There is no live vendor, Linux, macOS or remote-filesystem certification in this Windows run.

## Windows x64 acceptance

Node 24.18.0 and npm 11.16.0 ran all gates in the release directory. The first standalone run exposed premature removal of a foreground tool log. Cleanup was narrowed to ephemeral background jobs, and both full suites ran again against the corrected code.

| Gate | Final result |
| --- | --- |
| `npm test` | 187 passed, 0 failed, 0 skipped |
| `npm run build:standalone` | 33 source modules and 6 prompt resources bundled |
| `npm run test:standalone` | 38 passed, 0 failed, 0 skipped |
| `git diff --check` | Exit 0 |
| Both executable aliases | Version `2.1.358-slim.1`, 92,836,352 bytes each, byte-for-byte equal |
| SHA-256 | `9e0bfb183259d4e97d3ca5144d97bf6a5b9fa37d7832033bcf8e742e5ccda272` for both, matched both entries in `bin/SHA256SUMS.txt` |

Real Windows ConPTY tests used CP936 in cmd and pwsh. Each completed 25 local SSE requests and verified interrupted-stream closure. Both shells and the missing-key launch restored the cursor and console modes, with zero active child processes at exit. All three direct protocol tests checked session ID continuity through retries, compaction, side questions and cross-process resume, plus rotation at a fork and clear. The new-session command has its own regression check.
