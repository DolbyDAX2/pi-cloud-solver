# pi-cloud-solver

Reverse Subagent / Isolated Cloud Solver extension for the [Pi coding agent](https://pi.dev).

Lets an on-device (local) orchestrator model delegate hard algorithmic problems (`ask_cloud_solver`) or small, split subtasks (`cloud_subagent`) to fresh, ephemeral, isolated cloud model sessions — without ever sharing the main conversation context, project purpose/identity, real file paths, source code, secrets, or environment details.

## Features

- **`before_agent_start` hook**: Automatically injects the Reverse Subagent orchestration rule when running on a local provider (`home-llm`, `local-llama-router`, `ollama`, `llama.cpp`).
- **`ask_cloud_solver` tool**:
  - Sanitizes `technical_problem` and optional `code_context` using the **active** local model (zero VRAM swap) plus deterministic regex redaction for API keys, POSIX/Windows home paths, and private LAN IPs.
  - Spawns a fresh isolated `pi` child process in an empty temporary sandbox (`--no-tools --no-session --no-context-files --no-skills --no-prompt-templates --no-mcp`).
- **`cloud_subagent` tool**:
  - Delegates a single small subtask (`task`) or multiple independent subtasks (`tasks`, max 8) into **fresh, separate, ephemeral cloud sessions** — no persistent `session_id`, zero cross-task or parent-context leakage.
  - Supports optional `code_context` and `expected_output` per subtask, with the exact same local sanitization + deterministic redaction safety net.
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
| `PI_CLOUD_SOLVER_THINKING` | `high` | Thinking level (`off` to disable) |
| `PI_CLOUD_SOLVER_TIMEOUT_MS` | `300000` | Subprocess timeout in ms |
| `PI_CLOUD_SOLVER_ALWAYS_INJECT` | unset | Set `1` to inject prompt rule on cloud models too |
