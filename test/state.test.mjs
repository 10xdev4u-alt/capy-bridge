// A workspace remembered by one agent session must still be there for the next one.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BRIDGE = fileURLToPath(new URL("../src/capy-mcp.mjs", import.meta.url));
const STATE = join(mkdtempSync(join(tmpdir(), "capy-bridge-state-")), "threads.json");
const note = (text) => process.stderr.write(`[state] ${text}\n`);

function start() {
  const proc = spawn(process.execPath, [BRIDGE], {
    env: {
      ...process.env,
      CAPY_API_KEY: "test-key",
      CAPY_API_URL: "http://127.0.0.1:8799/api/v1",
      CAPY_DEVICE_ID: "device_test",
      CAPY_BRIDGE_STATE: STATE,
      HOME: "/tmp/empty-home-no-key",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const pending = new Map();
  let nextId = 1;
  proc.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  });
  proc.stderr.on("data", (d) => process.stderr.write(`[bridge] ${d}`));
  const rpc = (method, params) => {
    const id = nextId++;
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((r) => pending.set(id, r));
  };
  return { proc, rpc };
}

const first = start();
await first.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
const folder = "/tmp/capy-state-fixture";
const created = JSON.parse(
  (
    await first.rpc("tools/call", {
      name: "capy_create_thread",
      arguments: { message: "x", projectId: "proj_1", workspace: folder },
    })
  ).result.content[0].text,
);
note(`created ${created.threadId}, workspace reported: ${created.workspace?.present}`);
first.proc.kill();

const saved = JSON.parse(readFileSync(STATE, "utf8"));
if (saved[created.threadId] !== folder) throw new Error("workspace was not written to the state file");
note(`state file holds ${JSON.stringify(saved)}`);

const second = start();
await second.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
const reread = JSON.parse(
  (await second.rpc("tools/call", { name: "capy_get_thread", arguments: { threadId: created.threadId } }))
    .result.content[0].text,
);
note(`after restart, workspace path: ${reread.workspace?.path ?? "MISSING"}`);
if (reread.workspace?.path !== folder) throw new Error("workspace did not survive the restart");
second.proc.kill();

note("STATE CHECKS PASSED");
process.exit(0);
