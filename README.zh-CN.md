# slim-cc

[英文](README.md) | [简体中文](README.zh-CN.md)

**`slim-cc`（`2.1.358-slim.1`）** 是一款零遥测、无需额外安装运行时、支持直接配置 API 密钥的跨平台单文件编码命令行工具，对齐上游 **`2.1.358`**，原生支持 **Windows x64**、**macOS（Apple Silicon / Intel）** 与 **Linux（x64 / ARM64）**。

> 隶属 `slim-*` 洁净室精简编码代理家族
> - **[`takagisangmie/slim-cc`](https://github.com/takagisangmie/slim-cc)**（`2.1.358-slim.1` · Node 24 单文件 · 零遥测 · Agent Teams · 插件 · Cron · LSP · 技能 · 钩子 · 工作树）
> - **[`takagisangmie/slim-agy`](https://github.com/takagisangmie/slim-agy)**（`1.5.32-slim.6` · Go + Windows 内嵌 Python 3.13.3/`rg` · 零遥测 · Cascade · Swarm · `update_steps` · ACP）
> - **[`takagisangmie/slim-cdx`](https://github.com/takagisangmie/slim-cdx)**（`0.178.0-slim.5` · Go + Windows 内嵌 `rg` · 零遥测 · 42× 精简 · Responses/Chat/Messages · `apply_patch`）

---

## 核心特性

- **多协议直接接入 API 密钥**
  - 同时支持 **Anthropic Messages API**（`/v1/messages`，`x-api-key`）、**OpenAI Chat Completions API**（`/v1/chat/completions`，`Authorization: Bearer`，开箱兼容 OpenAI、DeepSeek、OpenRouter、Ollama、vLLM）与 **OpenAI Responses API**（`/v1/responses`，`Authorization: Bearer`）。
  - 配置优先级：CLI 参数（`--provider`、`--api-key`、`--base-url`、`--model`）→ 环境变量（`ANTHROPIC_*`、`OPENAI_*`、`DEEPSEEK_API_KEY`、`CLAUDE_PROVIDER`）→ 本地持久化凭据（`auth login [--global]` / `/login` / `/config`）。
  - 命令行输出、流式事件、日志与钩子均自动对活跃密钥动态脱敏。**彻底零遥测**：已移除全部遥测/OTLP 导出模块，不会向任何官方服务器上报数据。
- **跨平台单文件开箱即用**
  - 基于 Node 24 SEA 将全部 TypeScript 模块与 6 份提示词资源打入单个可执行文件，零 npm 运行时依赖，无需宿主机安装 Node.js、npm、Python 或 Git。
  - **Linux / macOS**：`Bash` 工具直接使用 `/bin/bash`（回退 `/bin/sh`）并通过进程组 `-pid` 回收子进程。`PowerShell` 工具需宿主机安装 `pwsh`。
  - **Windows**：`PowerShell` 工具按 `pwsh` → 系统自带 Windows PowerShell 5.1（UTF-8）→ `cmd.exe` 自动回退。`Bash` 工具需兼容的 Git Bash。
  - 无 Git 时工作树隔离自动回退为过滤后的目录副本（`dircopy`）。
- **代理引擎（对齐 `2.1.358`）**
  - **代理技能**：从 `.claude/skills/*/SKILL.md`、`~/.claude/skills/*/SKILL.md` 与 `.claude/commands/*.md` 渐进式发现，支持 `Skill` 工具与 `/<skill>` 按需加载，自动展开 `${CLAUDE_SKILL_DIR}` 和 `$ARGUMENTS`。
  - **文件化自定义子代理**：支持 `.claude/agents/*.md`、`~/.claude/agents/*.md` 与 `--agents JSON`，支持 `tools`、`model`、`effort`、`isolation: "worktree"`、`background: true` 及独立 `autoCompactWindow`。
  - **Agent Teams 多代理协作**：支持 `TeamCreate`、`TeamDelete`、`ListAgents`、持久化后台队友（`Agent` 传入 `name` + `team_name`）、JSONL 收件箱通信（`SendMessage` 单发给队友/`team-lead` 或 `*` 广播）、`TeammateIdle` 钩子、`--teammate-mode` 及通过 `TaskStop` 停止队友。
  - **插件、定时调度与本地 LSP**：支持标准插件目录（`.claude-plugin/plugin.json`、`commands/`、`skills/`、`agents/`、`hooks/hooks.json`、`.mcp.json`、`.lsp.json`），可通过 `--plugin-dir`、`slim-cc plugin ...` 与 `/plugin` / `/reload-plugins` 管理；支持 5 字段 Cron 与 `/loop` / `/schedule`（`CronCreate`、`CronList`、`CronDelete`、`ScheduleWakeup` 与 `.claude/scheduled_tasks.json` 持久化）；内置 stdio JSON-RPC `LSP` 客户端（9 项代码语义查询，设置 `ENABLE_LSP_TOOL=1` 后首轮直接暴露）。
  - **内置技能与完整交互命令**：内置 `/review`、`/security-review`、`/simplify`、`/verify`、`/batch`、`/debug`，完整补齐 `/doctor`、`/stats`、`/effort`（支持 `xhigh`）、`/fast`、`/allowed-tools`、`/autocompact`、`/add-dir`、`/cd`、`/rename`、`/resume`、`/copy`、`/todos`、`/tasks`、`/btw`、`/theme`、`/vim`，以及 `mcp serve`、`mcp reset-project-choices`、`purge` 等子命令。
  - **会话级 `--worktree` / `-w`**（支持 `head`/`fresh`）、`EnterWorktree`/`ExitWorktree`、`NotebookEdit`、**扩展钩子**（`PreToolUse`、`PostToolUse`、`PostToolBatch`、`UserPromptSubmit`、`InstructionsLoaded`、`DirectoryAdded`、`TaskCreated`、`TaskCompleted`、`PermissionDenied`、`TeammateIdle`、`CwdChanged`、`WorktreeCreate`、`WorktreeRemove`、`PreModelSwitch`、`PostModelSwitch`、`ConfigChange`、`Stop`、`StopFailure`、`Interrupt`、`SessionEnd` + **HTTP 钩子** 与 `CLAUDE_EFFORT` 注入）、**MCP**（标准输入输出、流式 HTTP 与资源工具）、**计划模式**、**两级 `stale_read` 校验**与**自动压缩熔断**（含超限响应式压缩与 `DISABLE_COMPACT`/`DISABLE_AUTO_COMPACT`）。

---

## 项目中的日常使用

请在受信任的项目中使用。命令钩子和 MCP 服务器可以启动本地程序。支持的配置依次从 `~/.claude-code-clone/settings.json`、`~/.claude/settings.json`、`.clone/settings.json`、`.claude/settings.json`、`.claude/settings.local.json` 加载。显式配置和命令行参数优先，权限列表和钩子逐层合并。项目设置不能重定向模型密钥。项目服务器写入 `.mcp.json` 的 `mcpServers` 字段，旧版 `.clone/mcp.json` 仍可使用。

启动时采集工作目录、操作系统、命令解释器，以及可用的 Git 分支与简要状态。加载全局及项目的 `CLAUDE.md`、`CLAUDE.local.md`、`.claude/CLAUDE.md`、规则和 `~/.claude/projects/<项目标识>/memory/MEMORY.md`。项目标识将绝对路径中的非英文字母和数字替换为短横线。输入 `/memory` 可查看来源，启动新会话可刷新快照。项目指令向上读取到最近的 Git 仓库根目录为止。非 Git 项目只读取当前目录和全局配置。会话启动时探测可用命令解释器，首轮默认发送 12 或 13 个核心工具。在 Windows 上可用 `CLAUDE_CODE_GIT_BASH_PATH` 指定可用的 Git Bash 程序。其他工具由 `ToolSearch` 按需加载。

| 交互输入 | 功能 |
|---|---|
| `/init`、`/memory` | 创建项目指令模板，保留已有文件，或查看已加载的指令来源与记忆。 |
| `@src/cart.js`、`@"带空格的文件"`、`!echo hello` | 附加带行号的文本文件，或执行本地命令，两者均经过工具权限检查。 |
| `/diff`、`/rewind [N]` | 预览会话改动，或撤回最近 N 轮（默认一轮）的消息和 Write、Edit 产生的文件变化。新建文件会删除，检测到外部修改时停止恢复。命令行和独立子会话的改动不在回滚范围内。 |
| `/clear`、`/compact [重点]` | 清空会话和检查点，保留磁盘文件，或按指定重点压缩对话。 |
| `/cost`、`/mcp`、`/hooks`、`/agents`、`/skills` | 查看词元用量、缓存命中率和费用估算，或列出可用集成。实际计费以服务商为准。 |
| `/review 改动` | 加载用户或项目中的 `.claude/commands/review.md`，用“改动”替换 `$ARGUMENTS`。 |

### Windows 交互会话

在命令提示符或 PowerShell 中运行 `slim-cc.exe`。中文控制台可以保留代码页 936。启动前设置 `ANTHROPIC_API_KEY` 或 `OPENAI_API_KEY`，进入后用 `/config` 查看当前配置。也可以用 `/login KEY` 将项目密钥保存到 `.clone/auth.json`。

- 粘贴多行内容后按回车键发送。用上下方向键回看历史和恢复草稿，用 Tab 键补全斜杠命令和以 `@` 开头的文件路径。
- 输入 `/copy` 复制最近一次回复，输入 `/copy 2` 复制倒数第二次回复。Windows 版向 `clip.exe` 发送 UTF-16LE 文本，避免代码页 936 下的中文乱码。若系统提供 Windows PowerShell，还会检查并移除 `clip.exe` 留在开头的额外编码标记。
- 用 `/mode plan` 进入只读模式，用 `/permissions default` 切回默认模式。按 Ctrl+C 可中断运行中的命令或回复。空闲时连按两次 Ctrl+C 或输入 `/exit` 即可退出。

### 2.1.358-slim.1 本地更新

- Anthropic 协议下，`sonnet` 和 `opus` 默认选用 Claude 5.6，推理强度默认为中等。旧网关可直接指定模型编号，或设置 `ANTHROPIC_DEFAULT_SONNET_MODEL` 和 `ANTHROPIC_DEFAULT_OPUS_MODEL`。技能可以单轮选用许可列表中的 5.5 模型。使用 `/claude-api` 查看迁移建议。
- 按 Shift+上或下方向键，或先按 Ctrl+X 再按 = 或 - 调整推理强度。按 Ctrl+X 再按 Ctrl+K 停止运行和排队中的代理。`/goal` 接受最多 8,000 个字符，`/goal clear` 可清除目标。`/code-review --base main` 审查从共同祖先到当前分支最新提交的改动。
- `/doctor prompt-audit` 检查指令和已保存的记忆中可能影响表达质量的写作要求。记忆文件超过 200 行或 25,000 个 UTF-8 字节时，启动提示和 `/status` 会报告截断。多个终端打开同一会话时会提示实时内容互不可见，由最近写入的终端负责定时提醒。
- `mcp_tool` 钩子在断线或会话失效后最多重试一次。请使用可重复调用的钩子工具。要求必须取得裁决时，设置 `"onFailure":"block"`。普通 MCP 写操作不会自动重放。`--init-only` 可单独运行本地初始化钩子。
- 损坏图片会尽量单独剔除。不支持图片的模型会收到一次纯文本重试。结构化回答被过滤时明确报错。Windows 长命令通过标准输入传递，中断搜索会标记部分结果，保存失败时保留原文件。
- [上游对照记录](UPSTREAM-358.md) 列明了 2.1.354 至 2.1.358 的同步范围，包括 Windows Git Bash 隐式删除路径检查。本地版本排除云端账号、远程执行、托管连接器、遥测、官方安装器和图形客户端相关变动。

### 2.1.358-slim.1 本地工作流

通过 Anthropic Messages、OpenAI Chat Completions 或 OpenAI Responses 发出的每个模型请求都会向所配置的模型端点发送 `X-Claude-Code-Session-Id` 请求头。Command Code 等网关可据此将连续对话、工具调用、重试、压缩摘要、`/btw` 提问和子代理请求归入同一会话。请求头的值与 `/status` 显示的会话 ID 一致。`--continue` 和 `--resume` 沿用原 ID。新建对话、执行 `/fork`、`/new` 或 `/clear` 会生成新 ID。开启会话持久化后，仍可用原 ID 恢复清空前的对话。

- `/diff` 按仓库展示差异，检查当前目录、直属子仓库及 `--add-dir`、`/add-dir` 添加的目录。可查看已暂存和未暂存的补丁及未跟踪文件清单。没有 Git 时仍可查看会话检查点。
- 在最上层分支运行 `/code-review --stack`。客户端沿第一父提交链查找本地分支，优先使用已有的默认分支引用作基线，按分支组织审查。Git 查询在本机完成，补丁交给已配置的模型，不会向拉取请求发布评论。
- 在 `permissions.deny` 或 `permissions.ask` 中指定具名参数，例如 `mcp__github__create_pull_request(repo:acme*)`。模式匹配完整参数值，`*` 可跨越斜杠，`?` 匹配单个字符。拒绝规则优先。审批时按 **Ctrl+X，再按 D** 可拒绝当前操作并让模型继续。
- 用 `skills` 或 `/skills` 查看已配置的 MCP 服务器通过技能扩展提供的技能，通过 `/docs:howto report.md` 或 `Skill` 工具调用。客户端按需获取正文，并依据服务器提供的文件清单校验入口文件。模型看不到仅供应用使用的工具。请只使用受信任服务器的技能。
- 使用 `-p --output-format json` 时，尚未读取结果的后台命令或子代理可触发后续轮次。`result` 保留最后一次回复。如有先前的回复，`earlier_results` 按时间顺序列出这些字符串。待唤醒计时器到期后，默认等待后台任务 600,000 毫秒，可通过 `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` 调整。
- `doctor` 和 `/doctor` 会报告沙箱生效状态、类 Unix 环境中的 Windows 路径及托管策略覆盖。无效的托管沙箱值会被忽略。没有系统策略文件时，可用 `CLAUDE_CODE_MANAGED_SETTINGS_PATH` 指定本地测试策略文件。`CLAUDE_CONFIG_DIR` 以字面量波浪号开头时会在启动时告警。目录已移动或被替换时，请先用 `/cd` 选定工作目录再启动子代理。

### 终端与会话操作

- 用 `/help` 查看本地命令和按键，用 Tab 补全命令和项目内的 `@路径`。支持括号粘贴的终端会保留多行内容，按一次回车即可整段发送。管道仍逐行提交。↑ 和 ↓ 可回看最近 200 条输入并返回草稿。登录、配置、审批和识别出的敏感输入不会加入这份内存历史。
- 未知斜杠命令会在本地提示，可用 `say /example` 明确发送文本。`/history` 预览近期输入。`/export notes.md` 或 `/export notes.json` 在项目内新建脱敏的可见对话记录，分享前请检查内容。
- 会话历史、检查点与工具日志保存在 `~/.claude-clone/projects/<编号>/`。编号取规范化工作目录路径的 SHA-256 前 16 位十六进制字符。日常运行不会创建项目配置目录。恢复旧版 `.clone/` 会话时，会把对应日志复制到用户目录。`purge` 只清理指定项目的新会话数据，保留项目设置与已保留的工作树。
- 压缩时沿用当前系统提示和工具定义，把摘要指令放在对话末尾。若模型在摘要中请求调用工具，客户端会忽略这些调用。
- 运行 `slim-cc sessions list` 查找会话编号，用 `--continue` 或 `--resume ID` 恢复。附加 `--fork-session` 创建分支，也可在交互中用 `/fork` 和 `/branches` 创建、查看分支。恢复摘要在标准错误流显示模式、模型、覆盖项和重新读取文件的提示。显式模型与模式参数优先。计划模式保持只读，直至输入 `/permissions default` 或批准 `ExitPlanMode`。高权限模式和临时授权需要重新确认。
- 审批时用 `y` 允许一次，在菜单提供时用 `s` 允许本会话完全相同的工具和参数，用 `e` 替换 JSON 参数并重新审批，或用 `n 理由` 拒绝并反馈。连续相同调用在第 3 和第 8 次收到提醒，超过 12 次无进展时停止。轮询结果发生变化会重新计数。
- 用 `/mcp resources [服务器]`、`/mcp read 服务器 URI` 和 `/mcp prompts [服务器]` 浏览已配置的资源和提示模板。标准输入输出通道关闭后，挂起调用立即失败。下次调用时重新连接并刷新工具，不会自动重放中断的操作。

Grep 默认以 `files_with_matches` 返回文件名。可用 `output_mode` 选择 `content` 或 `count`，用 `type` 筛选文件类型，使用 `-n` 控制行号，使用 `multiline` 跨行匹配。前台命令默认超时 120 秒，上限 600 秒。后台命令默认超时 30 分钟，上限 2 小时。预览默认 30,000 字符，上限 150,000 字符。使用 `TaskOutput` 获取后台输出，使用 `TaskStop` 停止任务。超长日志会返回完整文件路径。

`PreToolUse`、`PostToolUse` 和 `PostToolUseFailure` 支持正则匹配工具名。退出码 2 会阻断并反馈标准错误。钩子可在 JSON 的 `hookSpecificOutput` 中返回 `permissionDecision`（`allow`、`ask`、`deny`）、`permissionDecisionReason`、`updatedInput` 和 `additionalContext`，修改后的参数仍须通过结构校验和权限检查。

## 图片、网页与结构化输出

- 使用 `@screenshot.png` 或让代理通过 `Read` 读取不超过 5 MiB 的 PNG、JPEG、GIF 或 WebP。客户端核对文件扩展名与文件签名后，通过当前模型协议发送图片。会话记录和进度日志省略图片数据，恢复会话后需要重新附加图片。
- 使用 `ToolSearch` 启用 `WebFetch`。该工具遵循权限检查，仅访问公开的 HTTP 或 HTTPS 地址。连接前检查全部 DNS 结果，固定所选地址并拒绝重定向。可用 `allowedDomains` 和 `deniedDomains` 进一步限制域名。网页正文默认限时 15 秒，最多读取 512 KiB，返回 30,000 个字符。网页内容应作为不受信任的数据处理。
- 使用 `--effort low|medium|high|max` 或 `CLAUDE_EFFORT` 指定推理强度，未设置时省略该字段。可运行 `slim-cc -p --effort high --json-schema result.json "总结测试结果"`，也可直接传入 JSON。首次校验失败会要求模型纠正一次，再次失败则以非零状态退出。JSON 输出含 `structured_output`。内置校验器支持对象、数组、基础类型、常用范围约束、正则、枚举、组合条件和本地引用，不支持的关键字会明确报错。
- 交互终端为工具进度和差异着色，设置 `NO_COLOR` 即可关闭。管道与 JSON 输出自动禁用颜色。按 Ctrl+C 可中断当前请求或前台命令，空闲提示符下连按两次 Ctrl+C 或输入 `/exit` 退出。

## 2.1.358-slim.1 的上下文、输出上限与提示词缓存

三种协议默认配置 **500,000 词元上下文窗口**（支持 `--context-window N` 或 `CLAUDE_CONTEXT_WINDOW` 覆盖）以及每轮最多输出 **131,072 个词元**。请在模型支持的范围内设置正整数。命令行参数 `--max-tokens 20000` 优先级最高，其次是环境变量 `CLAUDE_MAX_TOKENS`，最后是 `--settings` 配置中的 `maxTokens` 字段，例如 `{"maxTokens":20000}`。

Anthropic、Chat Completions 和 Responses 默认允许 **10 分钟无有效响应**（`600000` 毫秒）。首个协议事件和此后的每个有效分片都受空闲超时保护。持续生成可以超过 10 分钟，注释和心跳帧不会重置计时。设置 `CLAUDE_HTTP_TIMEOUT_MS=900000` 可将空闲时间延长至 15 分钟，`--settings` 中显式指定的 `timeout` 优先。超时值须为 1 至 2,147,483,647 之间的整数，单位为毫秒，无效时沿用默认值。

瞬态错误与意外断流共用最多 3 次重试，间隔按指数增长。可用 `--settings '{"retries":0}'` 禁用重试。流式请求重试时保持流式，仍可接收服务端返回的 JSON。用户取消或遇到禁止重放的错误会立即停止。

工具参数在输出时被截断，代理会保留完整的调用，向模型返回对应的工具错误，提示它把剩余工作拆成小批次重试。若达到上限时没有工具调用，代理会保留已有回复，每次用户输入最多自动续写两次。第三次仍然截断且没有工具调用时，程序会报告 `max_tokens_truncated`，并以非零状态码退出。续写计入轮次与费用限制。

Anthropic 请求最多设置三个临时缓存断点，分别放在固定系统提示词、最后一项工具定义以及最新用户消息的最后一个非思考内容块上。用户消息的断点随请求移动，不写入会话历史。

## 代理功能

- 同一会话的各级子代理共享 **64 个后台并发名额**，总内存不超过 4 GiB 时默认为 **32 个**。可把 `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` 设为正整数来调整上限。超出名额的后台代理按提交顺序排队。嵌套代理需要等待父代理释放名额时，以及常驻团队成员达到上限时，仍会报告容量限制。子代理可用启动后台任务时取得的任务编号调用 `TaskStop`，停止自己启动的后台代理。
- 在技能文件头部设置 `context: fork`，技能会在独立对话中运行。`/技能名 参数` 和 `Skill` 工具都会返回子代理的最终答复。子代理继承父代理的权限限制。可用 `--add-dir 路径` 或 `permissions.additionalDirectories` 加入受信项目，从中发现技能与自定义代理。
- MCP 逐项跳过格式错误的工具定义，并记录 `mcp_warning` 告警。通过标准输入输出、HTTP 响应流或服务端 SSE 通道接收的通知会记录为 `mcp_notification` 事件。下一次模型请求会将队列中的通知作为不受信任的数据加入上下文。在 HTTP 服务器配置中设置 `"subscribe": false` 可关闭单独的 GET 订阅。
- 使用 `--input-format stream-json` 时，可在用户输入帧或其消息中传入 `"attachments":[{"type":"image","path":"preview.png"}]`。`UserPromptSubmit` 钩子会收到文件或图片的路径等元数据，不传入附件内容。
- Bash 权限规则会跳过 `cat` 命令中由带引号的结束标记界定的正文。输出重定向、结束标记之后的命令、解释器输入及未加引号的展开仍须检查。

启动前设置 `CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP=1`，即可在配置损坏时从同目录下有效的 `.bak` 文件恢复。支持 `--settings` 指定的文件、`.clone/mcp.json` 及工作区和用户目录的认证文件。例如，`.clone/auth.json.bak` 可用于恢复 `.clone/auth.json`。恢复后会保留备份，认证备份应与原始凭据同等保护。

## 快速开始

前往 [GitHub Releases](https://github.com/takagisangmie/slim-cc/releases) 下载对应平台单文件及同一版本的 `SHA256SUMS.txt`：

| 系统 | 架构 | 下载文件 |
|---|---|---|
| Windows | x64 | `slim-cc-windows-amd64.exe` |
| macOS | Apple Silicon | `slim-cc-darwin-arm64` |
| macOS | Intel | `slim-cc-darwin-amd64` |
| Linux | x64 | `slim-cc-linux-amd64` |
| Linux | ARM64 | `slim-cc-linux-arm64` |

### macOS 与 Linux

Linux 产物依赖与内嵌 Node 24 兼容的 glibc 环境。macOS 产物采用临时签名，未经公证。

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

以下示例假定已将可执行文件放入 `PATH` 并命名为 `slim-cc`（或直接写完整路径），并已通过环境变量或交互登录配置 API 密钥：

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

可用 `node scripts/build-sea.mjs --out PATH` 指定输出路径。[GitHub Actions](.github/workflows/ci-release.yml) 会在全部 5 个原生平台上自动构建并跑完离线与单文件测试，推送 `v*` 标签后自动汇总发布版本。

---

## 版本规范与免责声明

- **版本规范**：采用 `<官方版本号>-slim.<修订号>`（例如 `2.1.358-slim.1` 对应上游 `2.1.358`）。
- **免责声明**：本项目为面向研究与本地 API 密钥 使用的独立洁净室实现，**与 Anthropic 无任何关联、背书或赞助关系**，不包含任何商业产品的二进制、源码或专有提示词。源码采用 [MIT](LICENSE) 协议开源，第三方组件声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
