# pi-cloud-solver

Reverse Subagent / Isolated Cloud Solver extension for the [Pi coding agent](https://pi.dev).

Lets an on-device (local) orchestrator model delegate hard algorithmic problems (`ask_cloud_solver`) or small, split subtasks (`cloud_subagent`) to fresh, ephemeral, isolated cloud model sessions — without ever sharing the main conversation context, project purpose/identity, real file paths, source code, secrets, or environment details.

## Features

- **`before_agent_start` hook**: Automatically injects the Reverse Subagent orchestration rule when running on a local provider (`home-llm`, `local-llama-router`, `ollama`, `llama.cpp`).
- **`ask_cloud_solver` tool**:
  - Sanitizes `technical_problem` and optional `code_context` using the **active** local model (zero VRAM swap) plus deterministic regex redaction for API keys, POSIX/Windows home paths, and private LAN IPs.
  - Spawns a fresh isolated `pi` child process in an empty temporary sandbox (`--no-tools --no-session --no-context-files --no-skills --no-prompt-templates --no-mcp`).
- **`cloud_subagent` tool**:
  - Delegates a single small subtask (`task`) or multiple independent subtasks (`tasks`, max 8) into **fresh, separate, ephemeral cloud sessions** — no persistent `session_id`, no parent history (`--no-session`), no `AGENTS.md`/`CLAUDE.md` (`--no-context-files`), no skills/templates.
  - Defaults to **`thinking: medium`** (configurable via `PI_CLOUD_SUBAGENT_THINKING`; `ask_cloud_solver` stays `high`).
  - **Tools & MCP enabled by default** (e.g. Unreal Engine MCP, `read`, `edit`, `write`, `bash`) in the active project `cwd`. Use optional `tools` to filter allowed tools/MCP patterns (e.g. `read,edit,mcp__unreal__*`).
  - **Runtime `allowed_paths` guard**: Pass `allowed_paths` (globally or per task in `tasks`) to enforce a real `tool_call` allowlist via a temporary guard extension (covers built-in & wayfinder file tools, symlink resolution, and blocks `bash` unless `allow_bash: true`). Pass `allowed_paths: []` for MCP-only sessions with zero local file access.
  - Secrets/API keys are always redacted; real file/symbol/actor names are preserved by default so tool & MCP calls work reliably. Pass `isolated: true` to switch to a strict `--no-tools --no-mcp` empty temp sandbox with full anonymization.
  - Supports optional `code_context` and `expected_output` per subtask.
- **Commands**:
  - `/cloud [--model <m>] [--raw] <problem>`: Abstract a problem and send it to `ask_cloud_solver`.
  - `/cloud-task [--model <m>] [--raw] <task>`: Split a task into small isolated subtasks and delegate via `cloud_subagent`.

## Installation

### Via Pi Package Manager (Linux / macOS / Windows)

```bash
pi install git:github.com/DolbyDAX2/pi-cloud-solver
```

Or from Gitea:

```bash
pi install https://gitea.fatihdurdu.xyz/dolbydax2/pi-cloud-solver.git
```

### Manual Installation

Copy `extensions/cloud-solver.ts` to:
- Linux / macOS: `~/.pi/agent/extensions/cloud-solver.ts`
- Windows: `%USERPROFILE%\.pi\agent\extensions\cloud-solver.ts`

Then run `/reload` inside Pi.

## Configuration (Environment Variables)

| Variable | Default | Description |
|---|---|---|
| `PI_CLOUD_SOLVER_PROVIDER` | `antigravity` | Default cloud provider |
| `PI_CLOUD_SOLVER_MODEL` | `gemini-helium` | Default cloud model |
| `PI_CLOUD_SOLVER_THINKING` | `high` | Thinking level for `ask_cloud_solver` (`off` to disable) |
| `PI_CLOUD_SUBAGENT_THINKING` | `medium` | Thinking level for `cloud_subagent` (`off` to disable) |
| `PI_CLOUD_SOLVER_TIMEOUT_MS` | `300000` | Subprocess timeout in ms |
| `PI_CLOUD_SOLVER_ALWAYS_INJECT` | unset | Set `1` to inject prompt rule on cloud models too |
