# Where capy-bridge should go next

Measured on 2026-12-08, thearchmachine (Ryzen 3 3250U, 14 GB), Node 26.12.0 / bun 1.3.13,
Capy device `device_01M3VPX8KQ9…ANNE`, project `newgenGitHb`, model `particle/particle-1`.

Every number below came from running the thing, not from the docs.

## Baseline

| What | Measured | Notes |
| - | - | - |
| MCP startup + `initialize` + `tools/list` | 58 ms (bun) / 91 ms (node) | irrelevant to user-visible latency |
| Trivial delegate over SSE | **4.05 s** total, first frame at **1.01 s** | 11–13 events, one connection |
| Same task, poll every 3 s (today's loop) | 5.34 s, 3 requests | the 3 s tick is dead time |
| Same task, poll every 1 s | 4.00 s, 5 requests | matches SSE but 5× the requests |
| 3 delegates in parallel over SSE | 5.41 s wall, each 3.7–5.4 s | serial would be ~12 s |
| Workspace report, 20,799-file repo | 186 ms warm, **789 ms cold** for `git status` alone | 5 sequential git calls |

## Findings

1. **Streaming beats polling by the length of the poll tick, and gives a run-commit signal.**
   `GET /threads/{id}/stream?until=run` delivers the reply at the moment it commits and closes on
   `done`. The equivalent poll loop pays 3 s per tick and can read a half-committed run. Capy's own
   API notes call this "the one reliable way to know that a run's entries are committed".
   Resumption is free: keep the last `id:` and reconnect with `Last-Event-ID`.
2. **The evidence step is the most expensive local work, and most of it is redundant.**
   `git status` costs 100 ms warm and 789 ms cold on 20 k files; `diff --stat` costs 41 ms and is
   derivable from the patch. Four commands run sequentially that could run concurrently.
3. **State dies with the MCP process.** The thread→workspace map is in memory, so a T3 restart
   loses the ability to report a diff for threads started before it. Nothing re-derives it: the
   API does not expose a thread's workspace.
4. **There is no way to stop a delegate.** `POST /threads/{id}/interrupt` exists and is unused, so
   a runaway brief burns a thread until the agent notices.
5. **Errors are raw.** Capy returns tagged codes (`capy/ThreadNotFound`, `capy/DeviceAccessDenied`,
   `capy/RateLimited`) and our tools flatten them into a string. The previous art's `nextAction`
   pattern (`run_command` / `ask_human` / `retry` / `use_option`) is the better contract for an agent.
6. **Model choice is invisible.** `GET /models` returns 65 models for this account, all `Capy API`
   routed, with reasoning modes and `fast`/`pro` flags but **no prices** — price only exists in the
   docs page. A `capy_list_models` tool can still separate fast/cheap from heavy by flag.
7. **MCP progress notifications are pointless here.** T3 Code's MCP tool exposure has no
   `progress` support at all, so streaming progress into the chat is not available; SSE still
   helps us, it just helps silently.

## Roadmap

### P0 — correctness

| # | Change | Expected | Effort |
| - | - | - | - |
| 1 | ✅ Wait over SSE `until=run`, resuming with `Last-Event-ID` (issue #1) | −1.3 s per trivial call; correct run-commit semantics; resumable after a dropped connection | ~120 lines |
| 2 | ✅ Persist thread→workspace to `~/.local/state/capy-bridge/threads.json` (issue #2) | evidence survives a T3 or machine restart | ~30 lines |
| 3 | ✅ `capy_stop_thread` → `POST /interrupt` (issue #2) | a runaway delegate becomes stoppable | ~20 lines |
| 4 | ✅ Structured errors with `nextAction` (issue #3) | the calling agent knows whether to retry, ask a human, or fix a setting instead of guessing from prose | ~60 lines |

### P1 — capability

| # | Change | Why |
| - | - | - |
| 5 | ✅ `capy_list_models` (issue #7) | pick a free or fast model instead of inheriting the default |
| 6 | ✅ Attachments: `POST /files`, presigned upload, then attach on the message (issue #9) | hand Capy a screenshot or log without pasting text |
| 7 | ✅ `capy_subagents` (`GET /threads/{id}/subagents`) (issue #8) | see a fan-out subagent's status instead of a single opaque reply |
| 8 | ✅ `capy_doctor` preflight (issue #7) | check key, device, linked folder and project before a task fails mid-run |
| 9 | ✅ `capy_delegate_many` (issue #8) | 3 parallel briefs in 5.4 s wall, measured; today the agent must call three times serially |

### P2 — performance polish

| # | Change | Expected |
| - | - | - |
| 10 | ✅ Run the git report commands concurrently, drop `diff --stat`, truncate per file (issue #13) | warm 186 ms → ~35 ms |
| 11 | ✅ Adaptive poll (0.5 s → 3 s backoff) for clients that cannot stream (issue #14) | matches 1 s polling at a third of the requests |
| 12 | ✅ Cap patches by bytes and summarise the rest (issue #13) | a 20 k-line patch cannot eat a caller's context |
| 13 | ✅ Cache `GET /projects` and `GET /models` for the process lifetime (issue #15) | one fewer round trip per call |

## Non-goals

- Progress notifications — T3 does not render them.
- An ACP adapter — that is a different product (agent in the editor, not a tool), and a good one
  already exists.
- Reimplementing Capy's review/PR surface. The bridge delegates; Capy and GitHub own the rest.
