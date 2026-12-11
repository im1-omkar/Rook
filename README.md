# rook

Minimal, fast terminal-based AI coding agent built with **Bun** and **TypeScript**, inspired by [`pi`](https://github.com/badlogic/pi-mono).

![rook terminal UI](assets/rook.png)

## Features

- **Interactive TUI & One-Shot CLI**: Launches a custom ANSI/Kitty-keyboard TUI in TTY terminals, or runs non-interactively with `-p/--print` and piped `stdin`.
- **Streaming LLM Loop**: Streams text and thinking deltas live from any OpenAI-compatible endpoint (configured out of the box for NVIDIA NIM and OpenAI).
- **Parallel Read + Safe Tool Execution**: Validates tool arguments against JSON schemas, rejects truncated tool calls on `stopReason === 'length'`, batches contiguous `read` calls in parallel, and runs mutating/shell tools serially.
- **Detached `bash` Execution**: Spawns commands in their own process group (`PGID`), caps `stdout`/`stderr` tails at `32 KiB`, enforces timeouts, and `SIGKILL`s the entire process group on abort (`Esc` / `Ctrl+C`).
- **Safety Gate**: Resolves symlinks before file/shell access, blocks reads/edits on sensitive secret files (`.env`, private keys, `.npmrc`, etc.), allows safe read-only commands, and prompts before writes outside the workspace or risky shell commands.
- **Tree-Structured JSONL Sessions & Compaction**: Persists conversations under `~/.rook/sessions` with in-place branching (`/tree`, `/branch`), session resuming (`-r`, `/resume`), and manual or 80% auto-compaction (`/compact`).
- **Hierarchical `AGENTS.md` & Cross-Session Memory**: Automatically loads `AGENTS.md` (`global` → `parent` → `current`) and a compact index of `~/.rook/memory` notes into the system prompt.
- **Mid-Run Steering & Follow-Ups**: Inject steering instructions after the current tool batch (`/steer` or `Enter` while busy) or queue follow-up prompts (`/followup` or `Alt+Enter`).

---

## Requirements

- [Bun](https://bun.sh) (`v1.4+` recommended)
- An API key for NVIDIA NIM (`NVIDIA_API_KEY`) or any OpenAI-compatible API (`OPENAI_API_KEY`)

---

## Quick Start

```bash
# 1. Install dependencies
bun install

# 2. Configure your API key (or export it in your shell)
cp .env.example .env
# Edit .env and set NVIDIA_API_KEY=nvapi-... (or OPENAI_API_KEY=...)

# 3. Launch the interactive TUI
bun run dev

# Or run a single non-interactive prompt
bun run dev -- -p "Read package.json and summarize the scripts."
```

To install `rook` globally on your `PATH` via Bun:

```bash
bun link
rook
```

---

## CLI Usage & Options

```text
Usage: rook [options] [prompt]
```

| Flag | Description | Default |
| --- | --- | --- |
| `-m, --model <id>` | Model ID to use | `ROOK_MODEL` or `nvidia/nemotron-3.5-super-vl-120b-a12b` |
| `--base-url <url>` | OpenAI-compatible API base URL | `https://integrate.api.nvidia.com/v1` (or OpenAI default) |
| `--max-turns <n>` | Maximum agent turns per prompt | `20` |
| `--max-tokens <n>` | Max completion tokens per turn | Provider default |
| `--context-window <n>` | Override context window size (auto-compacts at 80%) | Auto-detected (`128000` default) |
| `--cwd <dir>` | Working directory for file & shell tools | Current directory |
| `-r, --resume [id\|path]` | Resume most recent session or a matching ID/path | — |
| `--session <path>` | Use or create a specific JSONL session file | Auto-created under `~/.rook/sessions` |
| `--no-session` | Disable JSONL session persistence | `false` |
| `-p, --print` | Print response non-interactively and exit | `false` |
| `-h, --help` | Show CLI help | — |

### Environment Variables

`rook` loads `.env` from `--cwd`, `~/.rook/.env`, and the `rook` package root (without overriding already-exported shell variables):

| Variable | Purpose |
| --- | --- |
| `NVIDIA_API_KEY` | API key for NVIDIA NIM (`https://integrate.api.nvidia.com/v1`) |
| `OPENAI_API_KEY` | API key for OpenAI or a custom OpenAI-compatible endpoint |
| `OPENAI_BASE_URL` / `NVIDIA_BASE_URL` | Override the API base URL |
| `ROOK_MODEL` | Override default model ID |
| `ROOK_HOME` | Override `~/.rook` base directory |
| `ROOK_SESSIONS_DIR` | Override `~/.rook/sessions` directory |
| `ROOK_MEMORY_DIR` | Override `~/.rook/memory` directory |
| `ROOK_CONTEXT_WINDOW` | Override context window token count |

---

## Built-in Tools

| Tool | Mode | Behavior & Caps |
| --- | --- | --- |
| `read` | Parallel | 1-based `offset`/`limit` reads (default `200` lines, max `500` lines, `32 KiB` total cap, `2000` chars/line cap) |
| `write` | Serial | Creates parent directories automatically and writes UTF-8 files |
| `edit` | Serial | Exact-match string replacement with CRLF/line hints on mismatch and `replaceAll` support |
| `bash` | Serial | Runs `bash -c` in a detached PGID, `30s` default timeout (`300s` max), `32 KiB` stdout/stderr tail caps, group `SIGKILL` on abort |
| `memory` | Serial | `list`, `read`, `save`, or `delete` markdown memories scoped to `project` or `global` under `~/.rook/memory` |

---

## TUI Commands & Shortcuts

### Slash Commands

| Command | Description |
| --- | --- |
| `/help` | Show keyboard shortcuts and slash commands |
| `/new`, `/clear` | Start a fresh session (new JSONL file) |
| `/tree [id]` | Browse the session tree and branch in-place |
| `/branch <id\|root>` | Branch in-place from a prior entry ID |
| `/resume [id]` | List or switch to a previous saved session |
| `/memory [list\|read\|save\|delete]` | Inspect, save, or delete cross-session memories |
| `/instructions` | Show loaded hierarchical `AGENTS.md` files |
| `/steer <msg>` | Inject a steering message after the current tool batch |
| `/followup <msg>` | Queue a follow-up prompt to run after the agent settles |
| `/model [id]` | Show or switch the active model |
| `/cwd [dir]` | Show or change the working directory |
| `/tools` | List available agent tools |
| `/usage` | Show session token and context window usage |
| `/expand` | Toggle compact/expanded tool & thinking output |
| `/compact` | Summarize older turns and store a compaction entry |
| `/exit`, `/quit` | Exit `rook` |

### Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Enter` | Send prompt (or queue steering message while agent is busy) |
| `Alt+Enter` | Queue follow-up while busy (inserts newline when idle) |
| `Shift+Enter` / `Ctrl+J` | Insert newline (also `\` + `Enter`) |
| `Up` / `Down` | Move cursor or browse prompt history |
| `Ctrl+O` | Toggle expanded tool/thinking output |
| `Ctrl+L` | Clear screen |
| `Esc` / `Ctrl+C` | Abort active turn/bash process (`Ctrl+C` twice or `Ctrl+D` exits) |

---

## `AGENTS.md` & Cross-Session Memory

- **`AGENTS.md` Hierarchy**: At session start and `/cwd` changes, `rook` loads `AGENTS.md` files from `$ROOK_HOME/AGENTS.md` (`~/.rook/AGENTS.md`) → ancestor directories → `<cwd>/AGENTS.md` (with symlink deduplication, `16 KiB` per-file cap, and `32 KiB` total cap) and injects them into the system prompt.
- **Persistent Memory**: Saved notes live as markdown files with frontmatter in `~/.rook/memory/` (`global/` and per-workspace `project/` slugs). A compact `<memory_index>` is included in the system prompt so the agent knows what notes exist and can load full notes on demand with the `memory` tool.

---

## Project Structure

```text
src/
├── ai/        # Provider-agnostic Message, Tool, StreamEvent types & OpenAI/NIM SSE wrapper
├── agent/     # Core turn loop, JSON schema validation, safety gate, steer/follow-up queues
├── tools/     # read, write, edit, detached bash, and memory tools
├── memory/    # Hierarchical AGENTS.md loader & cross-session markdown memory store
├── session/   # Tree-structured JSONL session manager & context compaction
├── tui/       # Custom terminal renderer, ANSI/Kitty key parser, editor, slash commands
└── cli/       # CLI argument parser, .env loader, TUI/print entrypoint, signal handling
scripts/
└── smoke-llm.ts  # Standalone LLM streaming & token usage smoke test
tests/            # bun:test unit & integration suites
```

---

## Development & Tests

```bash
# Typecheck src/, tests/, and scripts/
bun run typecheck

# Run the full test suite
bun test

# Bundle CLI to dist/index.js
bun run build

# Test raw LLM streaming and token counts against .env
bun run smoke:llm -- "Say hello in one sentence."
```
