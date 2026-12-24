# Lolly

A local, free coding agent that behaves like a lightweight Claude Code: it reads your project, edits files, runs commands, checks errors, and loops until the task is done. It runs on your laptop through [Ollama](https://ollama.com), so there are no API fees and no cloud calls.

```
lolly> add a /health endpoint to src/server.ts and run the tests
  > read_file {"path":"src/server.ts"}
  > edit_file {"path":"src/server.ts", ...}
  > run_command {"command":"npm test"}
Lolly Added GET /health in src/server.ts. 12 tests pass.
```

## Why no `npm install`?

The book's stack (Mastra + zod + ollama-ai-provider) is a great fit, but it needs a package install. Lolly implements the **same architecture** with the primitives already in Node 22.6+/24:

| Book concept | Lolly implementation |
| --- | --- |
| Agent (prompt + model + tools in a loop) | `src/agent/agent.ts` + `src/agent/prompt.ts` |
| Model layer (Ollama provider) | `src/model/ollama.ts` (Ollama `/api/chat`) |
| Tool layer (strict schemas) | `src/tools/` with runtime-validated JSON schemas |
| Memory | `src/memory.ts` -> `.lolly/history.json` |
| Workflows | `src/workflows/code-task.ts` (plan -> implement -> verify) |

Node runs the `.ts` files directly via built-in type stripping. Nothing to install, nothing to build. If you later want Mastra, the tool descriptions/schemas and system prompt can be lifted straight into `createTool` and `new Agent(...)`.

## Quick start (5 minutes)

### 1. Install prerequisites

- **Node.js 24** (recommended; Node 22.18+ also works with built-in TypeScript type stripping). Check with `node --version`. On Node 22.6–22.17, add `--experimental-strip-types` to the `node` commands below.
- **Ollama**: download from <https://ollama.com/download>, install, and start it:

```powershell
ollama serve
```

Keep this terminal open (or let the Ollama background service run).

### 2. Pull a local model

In a second terminal:

```powershell
ollama pull qwen2.5-coder:7b   # recommended on 16 GB RAM
# or for 8 GB RAM / CPU-only machines:
ollama pull qwen2.5-coder:3b
```

`qwen2.5-coder:7b` is reliable with tool calls; `llama3.2:3b` is lighter but more error-prone. You can switch models later with `/model <name>`.

### 3. Get Lolly

```powershell
git clone https://github.com/lolo-ikh/Lolly.git
cd Lolly
```

**No `npm install` is needed** — Lolly uses only built-in Node APIs and runs `.ts` files directly.

### 4. Configure (optional)

```powershell
# Windows (PowerShell)
copy .env.example .env
# macOS / Linux
cp .env.example .env
```

The defaults work out of the box (`OLLAMA_HOST=http://127.0.0.1:11434`, `LOLLY_MODEL=qwen2.5-coder:7b`, `LOLLY_NUM_CTX=4096`, per-conversation workspaces in `workspaces/`). Edit `.env` only if you want a different model, Ollama host, context size, or web search keys. `.env` is gitignored so your local settings stay private.

### 5. Run it

```powershell
npm test        # optional: sanity-check all built-in tools (no model required)
npm start       # interactive CLI (same as: node src/index.ts)
```

Try your first prompt:

```text
lolly> list the files in this workspace and tell me what this project does
```

Lolly creates an isolated folder under `workspaces/` and asks before editing files or running commands.

For the **browser UI**, run this in another terminal and open <http://127.0.0.1:5173>:

```powershell
npm run web
```

The UI shares the same workspaces and conversation history as the CLI, and lets you browse/choose any custom project folder, watch live file changes, inspect diffs, tune the model, and approve actions.

**Running against an existing project from any folder:**

```powershell
node C:\path\to\Lolly\src\index.ts --cwd C:\path\to\project "add a /health endpoint and run the tests"
```

On Windows you can also add `C:\path\to\Lolly\bin` to your `PATH` and type `lolly` anywhere.

## Usage

**Interactive** (asks permission before edits and commands):

```powershell
npm start
```

Every interactive start creates an isolated folder under `workspaces/` (for example `workspaces/2026-12-21T21-05-12-123-a1b2`). That folder is Lolly's entire world for that conversation, and its memory is stored in `<workspace>/.lolly/history.json`. Use `/new`, `/sessions`, and `/resume` to manage conversations.

**One-shot** (auto-approves tools, useful for scripts):

```powershell
node src/index.ts --cwd C:\path\to\project "explain this repo and add a short README"
node src/index.ts --new "prototype a small tool in a fresh workspace"
node src/index.ts --session my-session "continue the work in that workspace"
```

**Flags:** `--model <name>`, `--new`, `--session <id>`, `--workspaces <dir>`, `--cwd <path>`, `--yes`, `--no-color`, `--help`.

`--new`/`--session` cannot be combined with `--cwd` or `LOLLY_WORKDIR`. One-shot runs use the current folder unless you pass one of those session flags; interactive runs get a fresh workspace automatically.

**Slash commands:** `/help`, `/new [name]`, `/sessions`, `/resume <id>`, `/workspace`, `/terminals`, `/task <request>`, `/tools`, `/model <name>`, `/cwd [path]`, `/history`, `/clear`, `/yolo`, `/exit`.

`/task` runs the deterministic workflow: plan (no tools) -> implement (tool loop) -> verify (tool loop). Plain prompts use the single agent loop, which is usually enough.

### Web interface

A local browser UI shows the workspace tree, chat, files Lolly writes, and a live "Thinking process" timeline: thinking stream, analyze/plan/decide/verify decisions (with confidence and risk), tool calls, checks, metrics, approvals, and sub-agent activity. It does not expose the model's private chain-of-thought.

```powershell
npm run web
# open http://127.0.0.1:5173
```

Optional: `LOLLY_WEB_PORT=5173`, `LOLLY_WEB_HOST=127.0.0.1`. The UI uses the same conversation workspaces and history as the CLI.

- **Workspaces:** switch between conversations, create a fresh isolated workspace, or pick **any custom folder** using the built-in folder browser or the native Windows folder picker.
- **Live change tracking:** `A`/`M`/`D` badges update automatically via a file watcher and SSE (`/api/events`); click any file to view contents, or click a changed file to inspect its diff.
- **Model & speed manager:** run two models alongside each other, pull new Ollama models, and tune `num_ctx`, `temperature`, `top_p`, `repeat_penalty`, and `keep_alive` live.
- **Approvals:** Allow/Deny buttons appear in the timeline; high-risk actions (deletions, destructive commands) always require confirmation even with auto-approve on.

### Terminals

Lolly can now open and inspect real terminal sessions:

```text
lolly> start the dev server and tell me if it boots
  > open_terminal {"command":"npm run dev","description":"start server","initialWaitMs":1500}
  > read_terminal {"terminal_id":"t1h2p3x0","lines":40}
Lolly The server is running on port 3000; no errors in the log.
```

Use `read_terminal` to check status/exit code and decide the next step, `list_terminals` to see everything still open, and `close_terminal` to stop a server or watcher. Lolly closes any terminals it opened when you switch workspaces or exit.

## Tools

| Tool | Purpose |
| --- | --- |
| `list_files` | Discover the project structure |
| `read_file` | Read a file with line numbers, optionally a line range |
| `write_file` | Create or overwrite a file |
| `edit_file` | Exact find/replace with ambiguity checks |
| `delete_file` | Delete one file |
| `create_directory` | Create folders |
| `search_files` | Search contents (plain text or `/regex/`) |
| `run_command` | Run a short shell command and report exit code, stdout, stderr |
| `open_terminal` | Start a long-running command in a background terminal and return its id |
| `read_terminal` | Read output/status/exit code of a terminal (or list all when id is omitted) |
| `list_terminals` | List all background terminals with status and last line |
| `close_terminal` | Stop a background terminal and its child processes |
| `update_plan` | Maintain a live checklist of steps |
| `record_lesson` | Persist a durable workspace lesson in `.lolly/memory.json` |
| `web_search` | Search the web (SearXNG / Brave / Tavily / DuckDuckGo fallback) |
| `web_fetch` | Fetch a public URL and extract clean readable text |
| `delegate_task` | Delegate a bounded goal to a Planner, Researcher, Coder, or Reviewer sub-agent |
| `mcp__*` | Tools dynamically discovered from configured MCP servers |

All paths are resolved against the current conversation workspace and **anything outside it is refused**. Read-only tools run automatically; file changes, commands, and terminal control ask for confirmation in interactive mode (toggle with `/yolo` or `LOLLY_AUTO_APPROVE=1`).

### Learning, web & MCP, multi-agent

- **Persistent memory:** each workspace keeps `.lolly/history.json` (conversation) and `.lolly/memory.json` (lessons recorded by `record_lesson`, injected into future system prompts). Older verbose tool output is compacted before each model call to keep CPU inference fast.
- **Structured loop:** Analyze → Plan → Decide (with confidence/risk) → Execute → Verify, with one automatic strict-format retry when a small model emits broken JSON tool calls.
- **Web tools:** `web_search` uses a local SearXNG instance (`LOLLY_SEARX_URL`) or optional Brave/Tavily keys, with a keyless DuckDuckGo HTML fallback. `web_fetch` strips HTML/scripts, truncates output, and blocks private/local hosts by default (`LOLLY_ALLOW_LOCAL_FETCH=1` to override for testing).
- **MCP servers:** copy `mcp.example.json` to `.lolly/mcp.json` (or `mcp.json`) in the workspace and configure stdio servers. Tools are discovered as `mcp__<server>__<tool>` and appear automatically in the agent and UI ("MCP tools" in the model dialog, with a Reload button). Broken servers degrade gracefully.
- **Sub-agents:** `delegate_task` runs one specialized sub-agent at a time with isolated short-term memory and a step budget (default 6, max 8), returning a compact report. The UI shows `subagent:start/step/done` events live.

## Configuration

Copy `.env.example` to `.env`. Key values:

```
OLLAMA_HOST=http://127.0.0.1:11434
LOLLY_MODEL=qwen2.5-coder:7b
LOLLY_PARTNER_MODEL=
LOLLY_WORKSPACES_ROOT=workspaces
LOLLY_WORKDIR=.
LOLLY_MAX_STEPS=30
LOLLY_NUM_CTX=4096
LOLLY_TEMPERATURE=0.1
LOLLY_TOP_P=0.9
LOLLY_REPEAT_PENALTY=1.1
LOLLY_KEEP_ALIVE=10m
LOLLY_TIMEOUT_MS=240000
LOLLY_HISTORY=.lolly/history.json
LOLLY_AUTO_APPROVE=0
# Optional web search:
# LOLLY_SEARX_URL=http://127.0.0.1:8080/search
# LOLLY_BRAVE_KEY=
# LOLLY_TAVILY_KEY=
```

`LOLLY_WORKDIR=.` (or empty) lets interactive sessions use per-conversation workspaces. Set it to a real path to force every run into that one folder.

Conversation history is stored locally in `<workspace>/.lolly/history.json` (last 80 messages) so Lolly remembers earlier turns across restarts. `/resume <id>` reopens that history inside its own workspace; `/clear` resets just that conversation. Workspace lessons live in `<workspace>/.lolly/memory.json` and are never cleared by `/clear`.

## Testing without a model

```powershell
npm test                                    # exercises every tool + path safety
node test/mock-ollama.mjs                   # terminal 1: fake Ollama
$env:OLLAMA_HOST='http://127.0.0.1:11435'; $env:LOLLY_MODEL='mock-model'
node src/index.ts --no-color "create a test file"   # terminal 2: verifies the full tool loop
```

## Troubleshooting

- **`Could not reach Ollama at http://127.0.0.1:11434`** — start `ollama serve` and check `ollama list` shows your model. If Ollama runs elsewhere, set `OLLAMA_HOST` in `.env`.
- **`Model not found`** — run `ollama pull <name>` (see Quick start step 2), or set `LOLLY_MODEL` to a model you already have.
- **Slow first response on CPU** — lower `LOLLY_NUM_CTX` to `2048` or `4096` (or change it live in the web UI) and prefer a 3B–7B model.
- **Node fails to strip TypeScript types** — upgrade to Node 24, or add `--experimental-strip-types` to your `node` command.

## If tool calling is unreliable

Small local models sometimes ignore schemas. Fixes that usually work:

1. Use `qwen2.5:7b` instead of a 3B model, or switch with `/model`.
2. Reduce ambiguity: give Lolly a narrower task and let it run several turns.
3. Lower `LOLLY_TEMPERATURE` (default `0.1`).
4. Temporarily point `OLLAMA_HOST` at a cloud-compatible OpenAI-style endpoint later; the loop and tools stay the same.
5. If a small model writes a tool call as raw JSON text instead of using the tool-call channel, Lolly detects and executes it anyway.

## Layout

```
src/
  index.ts              entry point
  cli.ts                REPL, one-shot mode, slash commands
  config.ts             env config + per-conversation workspaces
  memory.ts             local conversation history
  agent/
    prompt.ts           Lolly's structured system prompt
    agent.ts            the tool-calling loop + risk gate + JSON repair
    context.ts          smart prompt pruning for CPU inference
  lessons.ts            persistent per-workspace lessons
  model/ollama.ts       Ollama HTTP client + tuned sampling options
  tools/
    schema.ts           tool definitions + validation
    paths.ts            workspace path guard
    index.ts            native tool registry + dynamic MCP refresh
    terminals.ts        background terminal sessions
    web.ts              web_search + web_fetch
    mcp.ts              MCP stdio client (dynamic tool discovery)
    delegate.ts         bounded sub-agent runner
    lessons.ts          record_lesson tool
  workflows/code-task.ts  plan -> implement -> verify
  web/
    changes.ts          file watcher + cumulative A/M/D diffs
    server.ts           local API + SSE event stream
web/
  index.html            UI shell
  styles.css            UI styling
  app.js                browser client
test/
  tools-smoke.ts        tool smoke test
  mock-ollama.mjs       fake Ollama server
```
