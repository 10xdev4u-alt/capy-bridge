# capy-bridge

[![test](https://github.com/10xdev4u-alt/capy-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/10xdev4u-alt/capy-bridge/actions/workflows/test.yml)

An MCP server that lets a coding agent hand work to [Capy](https://capy.ai) — and get the
**diff** back instead of a description of it.

Your agent keeps working in your folder. Capy runs the task in its own folder on your machine,
and the tool result carries `git status`, the diffstat and the patch, so the agent that
delegated verifies the work instead of trusting a summary.

```mermaid
sequenceDiagram
    participant You
    participant Agent as T3 Code / Claude Code / Codex
    participant Bridge as capy-bridge
    participant Capy as Capy thread (your machine)
    You->>Agent: "delegate the retry refactor to Capy"
    Agent->>Bridge: capy_delegate(workspace: "/tmp/task-1")
    Bridge->>Capy: POST /threads (device-pinned)
    Capy-->>Bridge: reply + files changed
    Bridge->>Bridge: git -C /tmp/task-1 diff
    Bridge-->>Agent: reply + status + patch
    Agent->>You: review the diff, apply it, commit
```

## Install

Needs Node 18+ (or `bun`). No dependencies.

```bash
# 1. a Capy API key — mint one at https://capy.ai/settings/api, then:
npx -y capy-bridge --setup
```

`--setup` reads the key from `CAPY_API_KEY`, a pipe (`echo capy_... | capy-bridge --setup`), or a
prompt, checks it against Capy, saves it to `~/.config/capy/api-key` at mode 600, and prints the
projects, device and linked folders it found. It never echoes the key.

The key is read from `CAPY_API_KEY` first, then `~/.config/capy/api-key`. It never goes in an
agent's config file.

Then register the server:

| Agent | Command |
| - | - |
| T3 Code | Settings → Tools → MCP servers, or `mcpServers` in `~/.t3/userdata/settings.json` |
| Claude Code | `claude mcp add capy -s user -- npx -y capy-bridge` |
| Codex | `codex mcp add capy -- npx -y capy-bridge` |
| Cursor | `~/.cursor/mcp.json` with the JSON below |

```json
{
  "mcpServers": {
    "capy": { "command": "npx", "args": ["-y", "capy-bridge"] }
  }
}
```

T3 Code picks up servers that Claude Code and Codex already have through **Settings → Tools →
Found in your agents**, so adding it once there covers all three.

## Tools

| Tool | What it does |
| - | - |
| `capy_delegate` | Create a thread, wait for it, return its reply plus the workspace diff |
| `capy_create_thread` | Start a thread and return at once, for work that runs in the background |
| `capy_wait_thread` | Block until a thread stops working and return its latest reply |
| `capy_send_message` | Follow-up message: `queue`, `steer`, or `interrupt`, with optional `files: [paths]` uploaded from this machine |
| `capy_delegate_many` | Hand several independent tasks over at once; threads run and are awaited in parallel (max 8) |
| `capy_subagents` | List the subagents a Capy thread spawned, with paths and status |
| `capy_stop_thread` | Interrupt the run in progress; the thread stays open |
| `capy_get_thread` | Status, title, whether it needs a person, and any question it is asking |
| `capy_thread_transcript` | Recent messages |
| `capy_list_models` | Models this account can run, with `fast`/`pro` flags and reasoning modes (`fast: true` filters) |
| `capy_doctor` | Preflight: key, API reachability, paired device, linked folders, state file — each failing check carries a fix |
| `capy_list_projects` | Project ids, for choosing where a thread runs |

## Where threads run

Device by default: no cloud machine, no machine time billed. The device id is read from
`CAPY_DEVICE_ID`, else from `~/.config/Capy/device-ids.json`.

| Setting | Effect |
| - | - |
| `CAPY_DEVICE_ID` | Pin to a specific paired machine |
| `CAPY_DEVICE_ROOT` | Work inside a folder instead of a fresh one (needs `projectId`) |
| `runOn: "cloud"` | Run on a Capy cloud machine, which costs credits |
| `workspace` | Absolute folder the agent must work in; the result carries its diff |
| `CAPY_BRIDGE_NO_CACHE` | Set to `1` to stop caching the project and model lists for the process lifetime |
| `CAPY_BRIDGE_STATE` | Where thread workspaces are remembered (default `~/.local/state/capy-bridge/threads.json`), so a restarted agent session still gets the diff |

A thread without a `projectId` always starts in a folder Capy creates on the device, and
`deviceRoot` is refused for it — that is Capy's rule, not the bridge's.

## How it waits

`capy_delegate` and `capy_wait_thread` follow the thread over Server-Sent Events
(`GET /threads/{id}/stream?until=run`), so a call returns when Capy's run actually commits, not one
poll tick later. A dropped connection reconnects with `Last-Event-ID` and replays nothing twice.
When the stream answers non-200, the bridge falls back to status polling with an adaptive tick —
0.5 s, doubling to a 3 s cap — so a quick run is caught at half a second and a long one costs no
more than a flat interval once the cap is reached.

Measured on one machine: 4.05 s to the reply over SSE against 5.34 s polling every 3 s.

## The diff, in practice

```json
{
  "threadId": "jam_...",
  "status": "idle",
  "reply": "Fixed and verified in /tmp/capy-loop-demo.",
  "workspace": {
    "path": "/tmp/capy-loop-demo",
    "git": true,
    "branch": "master",
    "status": "M greet.py",
    "diffStat": "greet.py | 2 +-",
    "patch": "diff --git a/greet.py b/greet.py\n...\n-    return f\"Hello, {name}\" + (\"!!\" if excited else \"\")\n+    return f\"Hello, {name}\" + (\"!\" if excited else \"\")"
  }
}
```

A patch is budgeted at 20,000 characters: whole file sections while they fit, one truncated section
across the line, and `patchOmitted` naming whatever did not fit.

Apply it yourself with `git apply`, or have the delegating agent do it — the point is that
nothing is copied between folders on trust.

## Development

```bash
node test/mock-capy.mjs &        # stand-in API on :8799
node test/bridge.test.mjs        # drives the server over stdio
node test/live-smoke.mjs         # one real thread on your device ("bridge-ok")
```

The mock passes and the live test fails is the useful signal: it means an assumption about the
API is wrong, not that the JSON parser broke.

## Errors

A failed tool call returns `isError` with a machine-readable body, so an agent knows whether to
retry, ask the caller, or fix a setting without parsing prose:

```json
{
  "error": {
    "code": "capy/ThreadNotFound",
    "message": "Capy API GET /threads/nope failed (capy/ThreadNotFound): Capy refused the request.",
    "nextAction": { "kind": "give_up", "say": "That id does not exist for this key." }
  }
}
```

`kind` is one of `retry` (with `afterMs`), `fix_setting` (with the setting to change),
`ask_human`, or `give_up`.

## Limitations

- The Patch is read from the folder the bridge names, so it only works when the bridge and the
  Capy device are the same machine.
- Threads without a project work in a folder under `/tmp` that the OS clears on reboot.
- Capy decides what a thread can do with your files. This server adds no guardrails; point
  `workspace` at a git repository so every change is recoverable.
- A thread needs a Capy plan or credits for cloud machines. Device threads do not.

## License

MIT. An independent project — Capy did not make it, and is not responsible for it.
Capy is a product of Particle AI.
