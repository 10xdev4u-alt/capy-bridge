// Live smoke test: drives the bridge against the real Capy API.
// Spends a little machine time and credits, so run it by hand, not in CI.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const server = spawn(process.execPath, [fileURLToPath(new URL("../src/capy-mcp.mjs", import.meta.url))], { stdio: ["pipe", "pipe", "pipe"] });
let buf = "";
const pending = new Map();
let nextId = 1;
server.stdout.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  }
});
server.stderr.on("data", (d) => process.stderr.write(`[bridge] ${d}`));

const rpc = (method, params) => {
  const id = nextId++;
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((r) => pending.set(id, r));
};
const note = (s) => process.stderr.write(`[test] ${s}\n`);

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });

const projects = JSON.parse((await rpc("tools/call", { name: "capy_list_projects", arguments: {} })).result.content[0].text);
note(`projects: ${projects.projects.map((p) => `${p.name}(${p.id})`).join(", ")}`);
const target = projects.projects.find((p) => /newgengithb/i.test(p.name)) || projects.projects[0];
if (!target) throw new Error("no projects visible to this key");

note(`delegating to ${target.name}`);
const res = await rpc("tools/call", {
  name: "capy_delegate",
  arguments: {
    message: "Reply with exactly the text: bridge-ok. Do not use any tools, do not inspect files.",
    projectId: target.id,
    title: "MCP bridge smoke test",
    timeoutSeconds: 300,
  },
});
const out = JSON.parse(res.result.content[0].text);
note(`delegate -> threadId=${out.threadId} status=${out.status} timedOut=${out.timedOut ?? false}`);
note(`reply=${JSON.stringify(out.reply)}`);
note(`url=${out.url}`);
if (res.result.isError) throw new Error(out);
server.kill();
process.exit(0);
