#!/usr/bin/env node
// Capy <-> MCP bridge. Exposes Capy threads as MCP tools over stdio so any MCP
// client (T3 Code, Claude Code, Codex, ...) can delegate work to Capy.
//
//   CAPY_API_KEY   required, minted in Capy under Settings -> API
//   CAPY_API_URL   optional, defaults to https://api.capy.ai/api/v1

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const KEY_FILE = () => join(homedir(), ".config", "capy", "api-key");

const API = (process.env.CAPY_API_URL || "https://api.capy.ai/api/v1").replace(/\/+$/, "");

// The key comes from the environment, else from a file, so a desktop app that never
// sourced a shell profile still works: ~/.config/capy/api-key, chmod 600.
function readKey() {
  if (process.env.CAPY_API_KEY) return process.env.CAPY_API_KEY.trim();
  for (const p of [KEY_FILE(), fileURLToPath(new URL("./.capy-key", import.meta.url))]) {
    try {
      const value = readFileSync(p, "utf8").trim();
      if (value) return value;
    } catch {}
  }
  return "";
}

const KEY = readKey();

// Threads run on the paired device by default, so delegation costs no cloud machine time.
// The device id comes from CAPY_DEVICE_ID, else from the desktop app's registration file.
function readDeviceId() {
  if (process.env.CAPY_DEVICE_ID) return process.env.CAPY_DEVICE_ID.trim();
  for (const p of [
    join(homedir(), ".config", "Capy", "device-ids.json"),
    join(homedir(), ".config", "capy", "device-ids.json"),
  ]) {
    try {
      const orgs = JSON.parse(readFileSync(p, "utf8")).orgs || {};
      const id = Object.values(orgs)[0];
      if (typeof id === "string" && id) return id;
    } catch {}
  }
  return "";
}

function readLinkedFolders() {
  for (const file of [
    join(homedir(), ".capy", "device", "workspaces.json"),
    join(homedir(), ".capy", "dock", "status.json"),
  ]) {
    try {
      const stored = JSON.parse(readFileSync(file, "utf8"));
      const folders = (stored.folders || []).map((f) => f.root).filter(Boolean);
      if (folders.length) return folders;
    } catch {}
  }
  return [];
}

const DEVICE_ID = readDeviceId();
const DEVICE_ROOT = (process.env.CAPY_DEVICE_ROOT || "").trim();
const VERSION = "0.1.0";
const TERMINAL = new Set(["idle", "failed", "waiting"]);

function log(...args) {
  process.stderr.write(`[capy-mcp] ${args.join(" ")}\n`);
}

class CapyError extends Error {
  constructor(message, { code, status, retryAfterMs } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

// What the calling agent should do about a failure, in a form it can act on without
// parsing prose. Capy tags its errors, so the tag decides; status codes cover the rest.
function nextActionFor(err) {
  const code = err.code ?? "";
  if (code === "capy/RateLimited" || (err.status ?? 0) >= 500) {
    return { kind: "retry", afterMs: err.retryAfterMs ?? 5000 };
  }
  if (code === "capy/Unauthorized") {
    return {
      kind: "fix_setting",
      setting: "CAPY_API_KEY",
      say: "Mint a key at https://capy.ai/settings/api and save it to ~/.config/capy/api-key.",
    };
  }
  if (code === "capy/Forbidden" || code === "capy/DeviceAccessDenied") {
    return {
      kind: "ask_human",
      say: "Capy refused this for the key's principal. Check project access and device permissions.",
    };
  }
  if (code === "capy/ThreadNotFound" || code === "capy/ProjectNotFound" || code === "capy/FileNotFound") {
    return { kind: "give_up", say: "That id does not exist for this key. List projects and threads again." };
  }
  if (code === "capy/InvalidRequest") {
    return { kind: "fix_setting", say: "Capy rejected the request; the message names the field." };
  }
  if (!err.status) {
    return { kind: "retry", afterMs: 2000, say: "The API could not be reached." };
  }
  return { kind: "ask_human" };
}

function describeError(err) {
  return {
    error: {
      code: err.code ?? (err.status ? `http_${err.status}` : "network_error"),
      message: err.message,
      nextAction: nextActionFor(err),
    },
  };
}

async function api(method, path, body) {
  if (!KEY) {
    throw new CapyError("CAPY_API_KEY is not set for the Capy MCP server.", {
      code: "capy/Unauthorized",
    });
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${KEY}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 429 || res.status >= 500) {
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        continue;
      }
    }
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      const code = json?.error?.code || json?._tag || json?.code || res.status;
      const msg =
        json?.error?.message || json?.message || (json?._tag ? "Capy refused the request." : text.slice(0, 500));
      const retryAfter = Number(res.headers.get("retry-after"));
      throw new CapyError(`Capy API ${method} ${path} failed (${code}): ${msg}`, {
        code,
        status: res.status,
        retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
      });
    }
    return json;
  }
  throw new CapyError("Capy API did not answer after retries.", { status: 503 });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function lastAssistant(threadId) {
  const page = await api("GET", `/threads/${threadId}/messages?limit=50`);
  const items = page.items || [];
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].source === "assistant" && items[i].text) return items[i];
  }
  return null;
}

async function summary(thread, reply) {
  const out = {
    threadId: thread.id,
    status: thread.status,
    title: thread.title,
    needsYou: thread.needsYou ?? false,
    ...(thread.ask?.text ? { ask: thread.ask.text } : {}),
    url: `https://capy.ai/t/${thread.id}`,
  };
  if (reply) out.reply = reply.text;
  if (WORKSPACES.has(thread.id)) out.workspace = await workspaceReport(WORKSPACES.get(thread.id));
  return out;
}

// Reads consecutive SSE frames out of a growing buffer, calling `onFrame` for each.
function makeFrameParser(onFrame) {
  let buffer = "";
  return (chunk) => {
    buffer += chunk;
    let split;
    while ((split = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      const name = /^event: (.*)$/m.exec(frame)?.[1]?.trim();
      const id = /^id: (.*)$/m.exec(frame)?.[1]?.trim();
      // SSE allows several data: lines in one frame; the payload is their lines joined.
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!name && !data) continue; // a comment or keepalive frame
      let parsed = null;
      if (data) {
        try {
          parsed = JSON.parse(data);
        } catch {}
      }
      onFrame({ name, id, data: parsed });
    }
  };
}

// Waits for a run to commit over SSE. Returns null when streaming is unavailable, so the
// caller can fall back to polling; otherwise the last reply seen and whether it timed out.
async function streamUntilRun(threadId, deadline) {
  let lastEventId;
  let reply = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1000, deadline - Date.now()));
    let res;
    try {
      res = await fetch(`${API}/threads/${threadId}/stream?until=run`, {
        headers: {
          Authorization: `Bearer ${KEY}`,
          Accept: "text/event-stream",
          ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
        },
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      return { reply, timedOut: true };
    }
    if (!res.ok) {
      clearTimeout(timer);
      return null;
    }
    let finished = false;
    let errored = false;
    const parse = makeFrameParser((frame) => {
      if (frame.id) lastEventId = frame.id;
      if (frame.name === "transcript" && frame.data?.source === "assistant" && frame.data.text) {
        reply = frame.data.text;
      }
      if (frame.name === "done") finished = true;
      // The server closes the stream after an error frame, so reconnecting would just fail
      // again: hand back to the polling fallback instead.
      if (frame.name === "error") {
        errored = true;
        finished = true;
      }
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    try {
      while (!finished) {
        const { done, value } = await reader.read();
        if (done) break;
        parse(decoder.decode(value, { stream: true }));
      }
    } catch {
      // A dropped connection reconnects below with Last-Event-ID.
    }
    clearTimeout(timer);
    if (errored) return reply ? { reply } : null;
    if (finished) return { reply };
    if (Date.now() > deadline) return { reply, timedOut: true };
  }
  // Three drops without a done frame: keep a reply if one arrived, otherwise report the timeout.
  return reply ? { reply } : { reply: null, timedOut: true };
}

// A fresh thread reports idle before it picks up the first message, and a device thread can
// stay idle while the desktop app runs the turn, so the agent's reply is the real signal.
const POLL_START_MS = 500;
const POLL_MAX_MS = 3000;

async function pollUntilReply(threadId, deadline) {
  let thread = await api("GET", `/threads/${threadId}`);
  let reply = null;
  let tick = POLL_START_MS;
  for (;;) {
    if (TERMINAL.has(thread.status) || thread.ask?.text) {
      reply = await lastAssistant(threadId);
      if (reply || thread.ask?.text) return await summary(thread, reply);
    }
    if (Date.now() > deadline) return { ...(await summary(thread, reply)), timedOut: true };
    // A run that ends quickly is caught at half a second; a long one costs no more than
    // the old flat tick once the interval has doubled up to the cap.
    await sleep(Math.min(tick, Math.max(0, deadline - Date.now())));
    tick = Math.min(tick * 2, POLL_MAX_MS);
    thread = await api("GET", `/threads/${threadId}`);
  }
}

async function waitFor(threadId, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  const streamed = await streamUntilRun(threadId, deadline);
  if (streamed?.reply) {
    const thread = await api("GET", `/threads/${threadId}`);
    const out = await summary(thread, { text: streamed.reply });
    return streamed.timedOut ? { ...out, timedOut: true } : out;
  }
  if (streamed?.timedOut) {
    const thread = await api("GET", `/threads/${threadId}`);
    return { ...(await summary(thread, streamed.reply ? { text: streamed.reply } : null)), timedOut: true };
  }
  // Streaming unavailable (a non-200 answer): fall back to status polling.
  return pollUntilReply(threadId, deadline);
}

// A delegated thread's workspace, by thread id, so its result comes back with evidence.
// Kept on disk: an agent session can restart between the delegation and the next read, and
// the API does not expose a thread's workspace, so memory alone loses the evidence for good.
const STATE_FILE =
  process.env.CAPY_BRIDGE_STATE || join(homedir(), ".local", "state", "capy-bridge", "threads.json");

function loadWorkspaces() {
  try {
    const stored = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    return new Map(Object.entries(stored).filter(([, dir]) => typeof dir === "string" && dir));
  } catch {
    return new Map();
  }
}

const WORKSPACES = loadWorkspaces();

const MAX_PARALLEL = 8;
const CACHED = new Map();

// Project and model catalogs rarely change within one agent session; a session that asks
// twice should not pay two round trips. CAPY_BRIDGE_NO_CACHE=1 turns it off.
async function cached(key, load) {
  if (process.env.CAPY_BRIDGE_NO_CACHE === "1") return load();
  if (CACHED.has(key)) return CACHED.get(key);
  const value = await load();
  CACHED.set(key, value);
  return value;
}
const MAX_FILE_BYTES = 262144000;

const MEDIA_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  log: "text/plain",
  csv: "text/csv",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  zip: "application/zip",
};

const mediaTypeOf = (name) =>
  MEDIA_TYPES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()] || "application/octet-stream";

// POST /files returns one presigned PUT per file; the bytes go straight there, with no
// Authorization header, then the message references the returned fileId.
async function uploadFiles(paths) {
  const entries = paths.map((path) => {
    const name = basename(path);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      throw new Error(`${path} does not exist.`);
    }
    if (!stat.isFile()) throw new Error(`${path} is not a file.`);
    if (stat.size === 0) throw new Error(`${path} is empty.`);
    if (stat.size > MAX_FILE_BYTES) throw new Error(`${path} is larger than the 250 MB Capy accepts.`);
    return { path, name, mediaType: mediaTypeOf(name), sizeBytes: stat.size };
  });
  const { targets } = await api("POST", "/files", {
    files: entries.map(({ name, mediaType, sizeBytes }) => ({ name, mediaType, sizeBytes })),
  });
  await Promise.all(
    entries.map(async (entry, i) => {
      const target = targets[i];
      const res = await fetch(target.url, {
        method: "PUT",
        headers: { "Content-Type": entry.mediaType, "Content-Length": String(entry.sizeBytes) },
        body: readFileSync(entry.path),
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw new Error(`Upload of ${entry.name} failed with HTTP ${res.status}.`);
    }),
  );
  return entries.map((entry, i) => ({ fileId: targets[i].fileId, name: entry.name }));
}
const MAX_REMEMBERED = 200;

function rememberWorkspace(threadId, dir) {
  WORKSPACES.set(threadId, dir);
  // Thread ids are ULIDs, and the map is written in insertion order, so the oldest entries
  // are the first ones out. Without this the file grows for the life of the machine.
  while (WORKSPACES.size > MAX_REMEMBERED) {
    WORKSPACES.delete(WORKSPACES.keys().next().value);
  }
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, `${JSON.stringify(Object.fromEntries(WORKSPACES), null, 2)}\n`, {
      mode: 0o600,
    });
  } catch (err) {
    log(`could not save workspace state to ${STATE_FILE}: ${err.message}`);
  }
}

const workspaceBrief = (dir) =>
  `Work only inside ${dir} on this machine. Create it if it does not exist, and put every file you create or change there.\n\n`;

function listFiles(dir, limit = 60) {
  const out = [];
  const walk = (current, depth) => {
    if (out.length >= limit || depth > 3) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= limit) return;
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "__pycache__") continue;
      const full = `${current}/${entry.name}`;
      if (entry.isDirectory()) walk(full, depth + 1);
      else {
        try {
          const stat = statSync(full);
          out.push({ path: full, bytes: stat.size, modified: stat.mtime.toISOString() });
        } catch {}
      }
    }
  };
  walk(dir, 0);
  return out;
}

// What the agent left behind, so the caller checks work instead of trusting the reply.
const PATCH_BUDGET = 20000;

function diffStatOf(patch) {
  let files = 0;
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) files++;
    else if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    else if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { files, additions, deletions, text: `${files} file(s) changed, ${additions} insertion(s)(+), ${deletions} deletion(s)(-)` };
}

// Whole file sections while they fit, one truncated section across the line, and the names of
// whatever did not fit — so a large diff never eats a caller's context and never hides a file.
function budgetedPatch(patch) {
  if (patch.length <= PATCH_BUDGET) return { patch, omitted: [] };
  const sections = patch.split(/(?=^diff --git )/m).filter(Boolean);
  const kept = [];
  const omitted = [];
  let used = 0;
  for (const section of sections) {
    // Prefixes vary: diff.mnemonicPrefix turns a/ and b/ into c/ and w/.
    const name = /^diff --git \S+ (?:.*\/)?(\S+)\s*$/m.exec(section)?.[1] ?? "unknown";
    if (used + section.length <= PATCH_BUDGET) {
      kept.push(section);
      used += section.length;
    } else if (kept.length === 0) {
      kept.push(`${section.slice(0, PATCH_BUDGET)}\n[truncated: this file's diff is longer than ${PATCH_BUDGET} characters]\n`);
      omitted.push(name);
    } else {
      omitted.push(name);
    }
  }
  return { patch: kept.join(""), omitted };
}

async function git(dir, ...args) {
  const { stdout } = await run("git", ["-C", dir, ...args], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

async function workspaceReport(dir) {
  if (!dir) return undefined;
  try {
    if (!statSync(dir).isDirectory()) return undefined;
  } catch {
    return { path: dir, present: false };
  }
  try {
    await git(dir, "rev-parse", "--is-inside-work-tree");
  } catch {
    return { path: dir, present: true, git: false, files: listFiles(dir) };
  }
  const report = { path: dir, present: true, git: true };
  // Each command fails on its own: a repository with no commits has no HEAD to diff against,
  // but its status is still worth reporting.
  const [branch, status, patch] = await Promise.all([
    git(dir, "rev-parse", "--abbrev-ref", "HEAD").catch(() => ""),
    git(dir, "status", "--porcelain").catch(() => ""),
    git(dir, "diff", "HEAD").catch(() => git(dir, "diff", "--cached").catch(() => "")),
  ]);
  if (!branch && !status && !patch) return { ...report, empty: true };
  report.branch = branch.trim() || undefined;
  report.status = status.trim() || "clean";
  const stat = diffStatOf(patch);
  report.diffStat = stat.text;
  const bounded = budgetedPatch(patch);
  report.patch = bounded.patch;
  if (bounded.omitted.length) report.patchOmitted = bounded.omitted;
  return report;
}

const TOOLS = [
  {
    name: "capy_delegate",
    description:
      "Hand a task to a Capy cloud agent and wait for its reply. Creates a Capy thread in a project and returns the agent's final message. Best for work that suits a separate parallel agent: long refactors, research, multi-file changes that end in a pull request.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "The task, written as a complete brief for an agent with no other context." },
        projectId: { type: "string", description: "Capy project id. Omit only for tasks that need no repository." },
        title: { type: "string", description: "Short thread title." },
        model: { type: "string", description: "Optional model id, such as 'claude-sonnet-4-5'. Omit for the project default." },
        machineSize: { type: "string", enum: ["small", "medium", "large", "ultra", "hyper", "bigguy"], description: "Cloud machine size. Ignored when the thread runs on the device." },
        runOn: { type: "string", enum: ["device", "cloud"], description: "Default device: runs in a folder on the paired computer, no cloud machine time. cloud needs credits." },
        deviceId: { type: "string", description: "Paired device id. Defaults to this machine's." },
        deviceRoot: { type: "string", description: "Folder on the device to work in, which needs a projectId. Without one the thread starts in a folder Capy creates, named after the thread id." },
        workspace: { type: "string", description: "Absolute folder the agent must work in, created if missing. The result then carries that folder's files, or its git status and diff, so you can verify the work instead of trusting the reply." },
        timeoutSeconds: { type: "integer", description: "How long to wait for the reply. Default 900." },
      },
      required: ["message"],
    },
  },
  {
    name: "capy_create_thread",
    description:
      "Start a Capy thread without waiting. Returns the thread id so the work runs in the background and you can check it later with capy_wait_thread.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string" },
        projectId: { type: "string" },
        title: { type: "string" },
        model: { type: "string" },
        machineSize: { type: "string", enum: ["small", "medium", "large", "ultra", "hyper", "bigguy"] },
        runOn: { type: "string", enum: ["device", "cloud"], description: "Default device." },
        deviceId: { type: "string" },
        deviceRoot: { type: "string" },
      },
      required: ["message"],
    },
  },
  {
    name: "capy_send_message",
    description: "Send a follow-up message to an existing Capy thread.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        text: { type: "string" },
        delivery: { type: "string", enum: ["queue", "steer", "interrupt"], description: "Default queue: wait until current work finishes." },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Absolute paths on this machine to attach. Each is uploaded first and referenced by fileId; 250 MB limit per file.",
        },
      },
      required: ["threadId", "text"],
    },
  },
  {
    name: "capy_wait_thread",
    description:
      "Block until a Capy thread stops working (idle, waiting on you, or failed) and return its latest reply.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        timeoutSeconds: { type: "integer", description: "Default 900." },
      },
      required: ["threadId"],
    },
  },
  {
    name: "capy_delegate_many",
    description:
      "Hand several independent tasks to Capy at once and wait for all of them. Threads are created and followed in parallel, so three briefs finish in about the time of one. Each task carries the same fields as capy_delegate: message, optional workspace, title, model, runOn, deviceRoot, deviceId, timeoutSeconds.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: MAX_PARALLEL,
          items: {
            type: "object",
            properties: {
              message: { type: "string" },
              workspace: { type: "string" },
              title: { type: "string" },
              model: { type: "string" },
              runOn: { type: "string", enum: ["device", "cloud"] },
              deviceRoot: { type: "string" },
              timeoutSeconds: { type: "integer" },
            },
            required: ["message"],
          },
        },
        timeoutSeconds: { type: "integer", description: "Default 900 for every task." },
      },
      required: ["tasks"],
    },
  },
  {
    name: "capy_subagents",
    description: "List the subagents a Capy thread spawned, with their paths and status.",
    inputSchema: {
      type: "object",
      properties: { threadId: { type: "string" } },
      required: ["threadId"],
    },
  },
  {
    name: "capy_stop_thread",
    description:
      "Interrupt the run in progress on a Capy thread. The thread stays open for later messages; this stops the turn that is running now.",
    inputSchema: {
      type: "object",
      properties: { threadId: { type: "string" } },
      required: ["threadId"],
    },
  },
  {
    name: "capy_get_thread",
    description: "Read a Capy thread's status, title, and whether it needs you.",
    inputSchema: {
      type: "object",
      properties: { threadId: { type: "string" } },
      required: ["threadId"],
    },
  },
  {
    name: "capy_thread_transcript",
    description: "Read the recent transcript of a Capy thread.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        limit: { type: "integer", description: "Default 20, max 200." },
      },
      required: ["threadId"],
    },
  },
  {
    name: "capy_list_models",
    description:
      "List the models this Capy account can run, with fast/pro flags and reasoning modes. Prices are not in the API; the docs page has them.",
    inputSchema: {
      type: "object",
      properties: {
        fast: { type: "boolean", description: "Only models flagged fast." },
      },
    },
  },
  {
    name: "capy_doctor",
    description:
      "Preflight before delegating: checks the key, API reachability, paired device, linked folders and where thread state is kept. Each failing check carries a fix.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "capy_list_projects",
    description: "List Capy projects with their ids, so you can pick a projectId for delegation.",
    inputSchema: { type: "object", properties: {} },
  },
];

// `runOn` defaults to the device: no cloud machine, no machine time billed.
function threadBody(args) {
  const body = { requestId: randomUUID(), message: args.message };
  if (args.workspace) body.message = workspaceBrief(args.workspace) + args.message;
  for (const key of ["projectId", "title", "model", "machineSize"]) {
    if (args[key]) body[key] = args[key];
  }
  const deviceId = args.deviceId || (args.runOn === "cloud" ? "" : DEVICE_ID);
  if (deviceId) {
    const root = args.deviceRoot || DEVICE_ROOT;
    // Capy only links a folder into a thread that belongs to a project; without one the
    // thread always starts in a folder Capy creates.
    if (root && !args.projectId) {
      throw new Error(
        "deviceRoot needs a projectId: a thread without a project always starts in a folder Capy creates on the device.",
      );
    }
    body.device = {
      deviceId,
      workspace: root ? { kind: "linked", root } : { kind: "worktree" },
    };
  }
  return body;
}

async function callTool(name, args) {
  switch (name) {
    case "capy_delegate": {
      const created = await api("POST", "/threads", threadBody(args));
      if (args.workspace) rememberWorkspace(created.id, args.workspace);
      return waitFor(created.id, args.timeoutSeconds ?? 900);
    }
    case "capy_create_thread": {
      const created = await api("POST", "/threads", threadBody(args));
      if (args.workspace) rememberWorkspace(created.id, args.workspace);
      return await summary(created);
    }
    case "capy_send_message": {
      const files = args.files?.length ? await uploadFiles(args.files) : undefined;
      const receipt = await api("POST", `/threads/${args.threadId}/message`, {
        text: args.text,
        delivery: args.delivery || "queue",
        clientKey: randomUUID(),
        ...(files ? { files } : {}),
      });
      return { threadId: args.threadId, ...(files ? { files } : {}), ...receipt };
    }
    case "capy_delegate_many": {
      const tasks = args.tasks || [];
      if (!Array.isArray(tasks) || tasks.length === 0) throw new Error("tasks must be a non-empty array.");
      if (tasks.length > MAX_PARALLEL) throw new Error(`At most ${MAX_PARALLEL} tasks per call; split the rest.`);
      // Build every body first: a bad task should fail the call before any thread exists.
      const bodies = tasks.map((task) => threadBody(task));
      const started = Date.now();
      const created = await Promise.all(
        bodies.map(async (body, i) => {
          const thread = await api("POST", "/threads", body);
          if (tasks[i].workspace) rememberWorkspace(thread.id, tasks[i].workspace);
          return thread;
        }),
      );
      const results = await Promise.all(
        created.map((thread, i) =>
          waitFor(thread.id, tasks[i].timeoutSeconds ?? args.timeoutSeconds ?? 900).catch((err) => ({
            threadId: thread.id,
            status: "failed",
            error: err.message,
          })),
        ),
      );
      return { wallMs: Date.now() - started, count: results.length, results };
    }
    case "capy_subagents": {
      const page = await api("GET", `/threads/${args.threadId}/subagents`);
      return {
        threadId: args.threadId,
        subagents: (page.items || []).map((s) => ({
          id: s.id,
          path: s.subagentPath,
          parentId: s.parentId,
          title: s.title,
          status: s.status,
        })),
      };
    }
    case "capy_stop_thread": {
      const receipt = await api("POST", `/threads/${args.threadId}/interrupt`);
      return { threadId: args.threadId, stopped: true, ...receipt };
    }
    case "capy_wait_thread":
      return waitFor(args.threadId, args.timeoutSeconds ?? 900);
    case "capy_get_thread":
      return await summary(await api("GET", `/threads/${args.threadId}`));
    case "capy_thread_transcript": {
      const page = await api("GET", `/threads/${args.threadId}/messages?limit=${Math.min(args.limit ?? 20, 200)}`);
      return {
        threadId: args.threadId,
        messages: (page.items || []).map((m) => ({ source: m.source, createdAt: m.createdAt, text: m.text })),
      };
    }
    case "capy_list_models": {
      const list = await cached("models", () => api("GET", "/models"));
      let items = list.items || [];
      if (args.fast) items = items.filter((m) => m.fast);
      return {
        default: list.default?.modelId ?? null,
        count: items.length,
        models: items.map((m) => ({
          id: m.id,
          name: m.name,
          fast: Boolean(m.fast),
          pro: Boolean(m.pro),
          reasoning: m.reasoningModes,
        })),
      };
    }
    case "capy_doctor": {
      const checks = [];
      const hasKey = Boolean(KEY);
      checks.push({
        name: "api_key",
        ok: hasKey,
        detail: hasKey ? "found in CAPY_API_KEY or the key file" : "no key found",
        ...(hasKey ? {} : { fix: nextActionFor(new CapyError("no key", { code: "capy/Unauthorized" })) }),
      });
      if (hasKey) {
        try {
          const projects = await api("GET", "/projects");
          checks.push({
            name: "api",
            ok: true,
            detail: `reachable, ${(projects.items || []).length} project(s) visible to this key`,
          });
        } catch (err) {
          checks.push({ name: "api", ok: false, detail: err.message, fix: nextActionFor(err) });
        }
      }
      checks.push({
        name: "device",
        ok: Boolean(DEVICE_ID),
        detail: DEVICE_ID || "no paired device id found",
        ...(DEVICE_ID ? {} : { fix: { kind: "fix_setting", setting: "CAPY_DEVICE_ID" } }),
      });
      const folders = readLinkedFolders();
      // Advisory: a device thread works in a folder Capy creates, so an unlinked folder only
      // matters when a brief wants a specific existing one.
      checks.push({
        name: "linked_folders",
        advisory: true,
        ok: folders.length > 0,
        detail: folders.length ? folders.join(", ") : "no folder linked to this device",
        ...(folders.length
          ? {}
          : { fix: { kind: "ask_human", say: "Link a folder to this computer in the Capy desktop app." } }),
      });
      checks.push({ name: "state_file", ok: true, detail: STATE_FILE });
      return { ok: checks.every((c) => c.ok || c.advisory), checks };
    }
    case "capy_list_projects": {
      const list = await cached("projects", () => api("GET", "/projects"));
      return {
        projects: (list.items || list.projects || []).map((p) => ({
          id: p.id,
          name: p.name,
          code: p.code,
          repositories: (p.repositories || p.repos || []).map((r) => r.fullName || r.name || r),
        })),
      };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "capy", version: VERSION },
      },
    });
  }
  if (method === "tools/list") {
    return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  }
  if (method === "tools/call") {
    try {
      const result = await callTool(params?.name, params?.arguments || {});
      return send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
      });
    } catch (err) {
      // Anything that is not a Capy answer is a local problem the caller can fix by
      // correcting its arguments, so it still gets a nextAction.
      const described =
        err instanceof CapyError
          ? describeError(err)
          : { error: { code: "bridge/invalid_arguments", message: err.message, nextAction: { kind: "fix_setting" } } };
      return send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(described, null, 2) }], isError: true },
      });
    }
  }
  if (method === "ping") {
    return send({ jsonrpc: "2.0", id, result: {} });
  }
  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

async function setup() {
  let key = (process.env.CAPY_API_KEY || "").trim();
  if (!key) {
    if (process.stdin.isTTY) {
      process.stdout.write("Paste a Capy API key from https://capy.ai/settings/api: ");
    }
    key = await new Promise((resolve) => {
      let data = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        data += chunk;
        if (process.stdin.isTTY && data.includes("\n")) {
          process.stdin.pause();
          resolve(data.trim());
        }
      });
      process.stdin.on("end", () => resolve(data.trim()));
    });
  }
  if (!key) {
    process.stderr.write("No key given. Pipe one in, set CAPY_API_KEY, or run it in a terminal.\n");
    process.exit(1);
  }
  const res = await fetch(`${API}/projects`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!res) {
    process.stderr.write(`Could not reach ${API}.\n`);
    process.exit(1);
  }
  if (!res.ok) {
    process.stderr.write(`Capy refused that key (HTTP ${res.status}). Nothing was saved.\n`);
    process.exit(1);
  }
  const projects = (await res.json()).items || [];
  mkdirSync(dirname(KEY_FILE()), { recursive: true });
  writeFileSync(KEY_FILE(), key, { mode: 0o600 });
  // mode only applies to a new file; tighten one that already exists with looser permissions.
  chmodSync(KEY_FILE(), 0o600);
  const folders = readLinkedFolders();
  process.stdout.write(
    [
      `Saved to ${KEY_FILE()} (mode 600)`,
      `Capy sees ${projects.length} project(s)`,
      `Device: ${DEVICE_ID || "none found — set CAPY_DEVICE_ID, or sign in to the Capy desktop app"}`,
      `Linked folders: ${folders.length ? folders.join(", ") : "none"}`,
      "",
      "Register the server with your agent, for example:",
      "  T3 Code      Settings -> Tools -> MCP servers",
      "  Claude Code  claude mcp add capy -s user -- npx -y capy-bridge",
    ].join("\n") + "\n",
  );
}

if (process.argv.includes("--version")) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}
if (process.argv.includes("--setup")) {
  await setup();
  process.exit(0);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log("dropping unparseable line");
      continue;
    }
    handle(msg).catch((err) => log("handler error:", err.message));
  }
});
process.stdin.on("end", () => process.exit(0));
log(`ready, api=${API}, key=${KEY ? "set" : "MISSING"}`);
