# Windows interactive audit · 2.1.353-slim.2

## Test setup

The Windows x64 tests run the actual single-file executable without `-p`. A Python standard-library bridge creates a Win32 pseudoconsole with `CreatePseudoConsole` and launches the shell inside a Windows job. Each shell selects code page 936. A native probe records the input/output code pages, the two console mode masks and cursor visibility before and after the CLI. The job counts all descendants before cleanup.

The fixture creates an isolated home and a Git project with Chinese path names under `.scratch`. It uses an ephemeral loopback Anthropic SSE endpoint and a dummy API key. It checks the requests received by the server as well as the VT output. No cloud account or live model is involved.

## Reproduction and fixes

- With inherited `TERM=dumb`, the earlier input path could insert the literal backspace byte into the prompt or ignore Delete. The terminal now uses the editing-capable readline interface. Both backspace encodings and Delete in the middle of wide Chinese text are covered.
- On this Windows console the host consumed the bracketed-paste markers. The earlier CLI submitted a four-line paste as four model requests before confirmation. On real Windows console input only, the fallback groups newline bursts with a 25 ms quiet interval. Explicitly framed paste still uses the marker decoder and ordinary pipes keep the line protocol. An unframed paste split by pauses longer than the interval cannot always be distinguished from separate Enter presses.
- Interruption during a partial reply could leave the next prompt on the same line. A local command could report the underlying abort instead of a clean interruption. Cancellation now clears pending output, ends the partial line, cancels a pending approval and returns to the prompt. Queued input cannot automatically approve a tool. Exit restores raw mode, disables bracketed paste and shows the cursor.
- Bare startup used to show only the model prompt. The interactive hint now gives the provider's environment variable, project login command and local settings command. The new `/mode` alias accepts the same arguments as `/permissions`.
- Native Unicode console I/O and existing child-shell handling preserved Chinese text under CP936. No process-wide code-page change was needed.

## Interactive evidence

Direct runs of `bin/slim-cc.exe` on Windows 10 build 19045 produced these results. The mode tuple is input CP, output CP, input flags, output flags, cursor visible. Every shell returned CLI exit code 0.

| Host | Child shells | Mock requests | Mode tuple before and after | Total job processes | Active at exit | Exit route |
| --- | --- | ---: | --- | ---: | ---: | --- |
| cmd.exe with TERM=dumb and no pwsh on PATH | Windows PowerShell 5.1 and Git Bash | 25 | 936 936 503 7 1 | 42 | 0 | /exit |
| pwsh 7.4.17 | pwsh and Git Bash | 25 | 936 936 503 7 1 | 45 | 0 | Ctrl+C twice at idle |
| cmd.exe without a key | None requested | 0 | 936 936 503 7 1 | 11 | 0 | /exit |

All three direct runs had zero drain time. A preliminary run under load had two active job entries at shell exit. The probe now records the instantaneous count and allows up to two seconds for job accounting and process shutdown, then fails on any remaining process before cleanup.

| Check | Evidence |
| --- | --- |
| Rendering | A clean mode/model prompt, intact English and Chinese SSE text, Read/Edit progress bullets and diff counts. Checked for replacement characters, common mojibake, leftover escape fragments, key disclosure, stack traces and login walls. |
| Input | Exact server text after Backspace and Delete, CR/CRLF/LF pastes held until Enter with one request each, Up recalled the multiline prompt, Down restored a draft, Tab completed /status. |
| Tools and approval | Read a Chinese filename, approved Edit preserved CRLF, denied Write with a Chinese reason, denied with Ctrl+X D, interrupted a pending approval and verified plan mode refused the write. PowerShell and Bash returned exact Chinese output. |
| Commands | /help, /status, /model and model change, /effort and high setting, /mode, /permissions plan and default, /diff, /compact, /cost, /doctor, /exit. The mock verified the new model and effort on subsequent requests. |
| Interrupt recovery | Ctrl+C stopped a 90-second shell command and an open SSE response. The server observed socket closure. A follow-up request completed with no partial assistant text in history. |
| Workspace | Git porcelain matched the initial fixture, the intended file edit was verified separately, the denied file stayed absent and no project .clone directory appeared. |

The tests cover the Windows ConPTY transport used by Windows Terminal. They do not exercise the Windows Terminal GUI, font rasterization, clipboard menu, or a physical IME candidate window.

## Reproduction

Run `npm test`, `npm run build:standalone` and `npm run test:standalone` from the repository root. The standalone tests also copy the executable to a path with spaces and Chinese characters. The Windows interactive test harness requires Windows with ConPTY, Python 3, Git and pwsh. These test dependencies are separate from the standalone executable.

To repeat only the pseudoconsole tests after building, run `node --test --test-name-pattern "real Windows ConPTY" tests/standalone.test.ts`.

## Acceptance record

- The final `npm test` run passed 160 of 160 in 309.99 s, with zero failures, cancellations or skips. Two earlier runs each passed 159 of 160. The first exceeded the 45 s MCP fixture process timeout and the second exceeded the 10 s wait for initial PowerShell output. Both passed together on the final full run with the original timeouts and assertions. The underlying source of the scheduling delays was not isolated.
- `npm run build:standalone` built the Windows x64 SEA with 32 modules and 6 prompt assets. Both `bin/slim-cc.exe` and `bin/slim-cc-windows-amd64.exe` reported `2.1.353-slim.2` and measured **92,804,096 bytes** each.
- A full buffer comparison found the two binaries identical. Independently computed SHA-256 hashes matched both entries in `bin/SHA256SUMS.txt` and the build output, `1c92937e5e767547a1bc876a4ed063dc8e46be11fdb42cc020c8e74a94d03f1b`.
- `npm run test:standalone` passed 25 of 25, with zero failures, cancellations or skips. The three isolated ConPTY runs matched the direct runs above, including the exact job counts, zero active processes at shell exit and zero drain time. The copy-in-isolation check took 7.55 s in cmd, 13.71 s in pwsh and 4.61 s for bare startup without a key.
