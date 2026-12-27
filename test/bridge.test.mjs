// Drives the bridge over stdio exactly as an MCP client would.
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const BRIDGE = fileURLToPath(new URL("../src/capy-mcp.mjs", import.meta.url));
const server = spawn(process.execPath, [BRIDGE], {
  env: {
    ...process.env,
    CAPY_API_KEY: "test-key",
    CAPY_API_URL: "http://127.0.0.1:8799/api/v1",
    CAPY_DEVICE_ID: "device_test",
    CAPY_BRIDGE_STATE: "/tmp/capy-bridge-test-state.json",
  },
  stdio: ["pipe", "pipe", "pipe"],
});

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
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  }
});
server.stderr.on("data", (d) => process.stderr.write(`[bridge] ${d}`));

function rpc(method, params) {
  const id = nextId++;
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((resolve) => pending.set(id, resolve));
}

function note(text) {
  process.stderr.write(`[test] ${text}\n`);
}

const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
note(`initialize -> ${JSON.stringify(init.result.serverInfo)} proto=${init.result.protocolVersion}`);

const list = await rpc("tools/list", {});
note(`tools/list -> ${list.result.tools.map((t) => t.name).join(", ")}`);

const models = JSON.parse((await rpc("tools/call", { name: "capy_list_models", arguments: {} })).result.content[0].text);
note(`list_models -> default=${models.default} count=${models.count} fast=${models.models[0].fast}`);
if (models.default !== "particle/particle-1") throw new Error("default model missing");
const fastOnly = JSON.parse((await rpc("tools/call", { name: "capy_list_models", arguments: { fast: true } })).result.content[0].text);
if (fastOnly.count !== 1) throw new Error(`fast filter returned ${fastOnly.count}`);

await rpc("tools/call", { name: "capy_list_models", arguments: {} });
await rpc("tools/call", { name: "capy_list_projects", arguments: {} });
const cacheState = await (await fetch("http://127.0.0.1:8799/__last")).json();
note(`cache -> modelCalls=${cacheState.streamStats.modelCalls} projectCalls=${cacheState.streamStats.projectCalls} after 5 lookups`);
if (cacheState.streamStats.modelCalls !== 1) throw new Error("models were not cached");
if (cacheState.streamStats.projectCalls !== 1) throw new Error("projects were not cached");

const doctor = JSON.parse((await rpc("tools/call", { name: "capy_doctor", arguments: {} })).result.content[0].text);
note(`doctor -> ok=${doctor.ok} checks=${doctor.checks.map((c) => `${c.name}:${c.ok}`).join(" ")}`);
if (!doctor.checks.find((c) => c.name === "api")?.ok) throw new Error("doctor: api check failed");

const projects = await rpc("tools/call", { name: "capy_list_projects", arguments: {} });
note(`list_projects -> ${projects.result.content[0].text.replace(/\s+/g, " ")}`);

const created = await rpc("tools/call", { name: "capy_create_thread", arguments: { message: "find the slow test", projectId: "proj_1" } });
const createdObj = JSON.parse(created.result.content[0].text);
note(`create_thread -> ${createdObj.threadId} status=${createdObj.status}`);
if (createdObj.status !== "working") throw new Error("expected working");
if (createdObj.title !== "find the slow test") throw new Error(`bad title ${createdObj.title}`);

const body = await (await fetch("http://127.0.0.1:8799/__last")).json();
note(`create body device -> ${JSON.stringify(body.lastCreate.device)}`);
if (body.lastCreate.device?.deviceId !== "device_test") throw new Error("thread was not pinned to the device");

const fixture = "/tmp/capy-ws-fixture";
await mkdir(fixture, { recursive: true });
await writeFile(`${fixture}/note.txt`, "hello");
const withWs = await rpc("tools/call", {
  name: "capy_create_thread",
  arguments: { message: "x", workspace: fixture },
});
const wsObj = JSON.parse(withWs.result.content[0].text);
note(`workspace report -> present=${wsObj.workspace?.present} files=${wsObj.workspace?.files?.length}`);
if (wsObj.workspace?.files?.length !== 1) throw new Error("workspace report missing files");

// A repo with a change larger than the patch budget, to prove the diff is bounded by file.
const bigRepo = "/tmp/capy-big-diff-fixture";
execFileSync("rm", ["-rf", bigRepo]);
await mkdir(bigRepo, { recursive: true });
const gitIn = (args) => execFileSync("git", ["-C", bigRepo, ...args], { encoding: "utf8" });
gitIn(["init", "-q"]);
gitIn(["config", "user.email", "t@t"]);
gitIn(["config", "user.name", "t"]);
await writeFile(`${bigRepo}/huge.txt`, "line\n".repeat(6000));
await writeFile(`${bigRepo}/small.txt`, "before\n");
gitIn(["add", "-A"]);
gitIn(["commit", "-qm", "base"]);
await writeFile(`${bigRepo}/huge.txt`, "changed line\n".repeat(6000));
await writeFile(`${bigRepo}/small.txt`, "after\n");

const bigReport = JSON.parse(
  (
    await rpc("tools/call", {
      name: "capy_create_thread",
      arguments: { message: "x", projectId: "proj_1", workspace: bigRepo },
    })
  ).result.content[0].text,
).workspace;
note(`big diff -> patch=${bigReport.patch.length} chars omitted=${JSON.stringify(bigReport.patchOmitted)} stat=${bigReport.diffStat}`);
if (bigReport.patch.length > 20500) throw new Error("patch was not bounded");
if (!bigReport.patch.includes("[truncated")) throw new Error("truncated section missing");
if (!bigReport.diffStat.includes("2 file(s) changed")) throw new Error(`diffstat wrong: ${bigReport.diffStat}`);

const waited = await rpc("tools/call", { name: "capy_wait_thread", arguments: { threadId: createdObj.threadId, timeoutSeconds: 60 } });
const waitedObj = JSON.parse(waited.result.content[0].text);
note(`wait_thread -> status=${waitedObj.status} reply=${JSON.stringify(waitedObj.reply)}`);
if (waitedObj.status !== "idle") throw new Error("expected idle");
if (!waitedObj.reply.includes("acme/app#42")) throw new Error("reply not returned");

const streamed = await (await fetch("http://127.0.0.1:8799/__last")).json();
note(`stream stats -> ${JSON.stringify(streamed.streamStats)}`);
if (streamed.streamStats.requests < 1) throw new Error("wait did not use the stream");
if (streamed.streamStats.resumes < 1) throw new Error("stream did not resume with Last-Event-ID");

await mkdir("/tmp/capy-upload-fixture", { recursive: true });
await writeFile("/tmp/capy-upload-fixture/log.txt", "error: the thing broke\n");
const sentWithFile = JSON.parse(
  (
    await rpc("tools/call", {
      name: "capy_send_message",
      arguments: { threadId: createdObj.threadId, text: "see the log", files: ["/tmp/capy-upload-fixture/log.txt"] },
    })
  ).result.content[0].text,
);
note(`send_message with file -> files=${JSON.stringify(sentWithFile.files)}`);
if (sentWithFile.files?.[0]?.fileId !== "file_1") throw new Error("file was not uploaded");
const uploadState = await (await fetch("http://127.0.0.1:8799/__last")).json();
note(`upload -> ${JSON.stringify(uploadState.streamStats.uploads[0])} messageFiles=${JSON.stringify(uploadState.streamStats.lastMessageFiles)}`);
const expectedBytes = Buffer.byteLength("error: the thing broke\n");
if (uploadState.streamStats.uploads[0]?.bytes !== expectedBytes) throw new Error("uploaded bytes mismatch");
if (uploadState.streamStats.lastMessageFiles?.[0]?.name !== "log.txt") throw new Error("message did not reference the file");

const missingFile = await rpc("tools/call", {
  name: "capy_send_message",
  arguments: { threadId: createdObj.threadId, text: "x", files: ["/tmp/capy-upload-fixture/nope.txt"] },
});
if (!missingFile.result.isError) throw new Error("a missing file should error");
note(`missing file -> ${JSON.parse(missingFile.result.content[0].text).error.code}`);

// Fallback path: with the stream answering 503, the same wait must still return the reply.
await fetch("http://127.0.0.1:8799/__config", { method: "POST", body: JSON.stringify({ disableStreams: true }) });
const offlineStream = JSON.parse(
  (await rpc("tools/call", { name: "capy_create_thread", arguments: { message: "fallback" } })).result.content[0].text,
);
const fallbackStart = Date.now();
const fallback = JSON.parse(
  (
    await rpc("tools/call", {
      name: "capy_wait_thread",
      arguments: { threadId: offlineStream.threadId, timeoutSeconds: 30 },
    })
  ).result.content[0].text,
);
const fallbackState = await (await fetch("http://127.0.0.1:8799/__last")).json();
note(`stream 503 fallback -> reply=${JSON.stringify(fallback.reply)} in ${Date.now() - fallbackStart}ms, status polls=${fallbackState.streamStats.statusPolls}`);
if (!fallback.reply?.includes("acme/app#42")) throw new Error("fallback poll did not return the reply");
if (fallbackState.streamStats.statusPolls < 1) throw new Error("fallback never polled status");
await fetch("http://127.0.0.1:8799/__config", { method: "POST", body: JSON.stringify({ disableStreams: false }) });

// An SSE error frame closes the stream; the wait must fall back at once, not reconnect twice.
await fetch("http://127.0.0.1:8799/__config", { method: "POST", body: JSON.stringify({ streamError: true }) });
const erroredStream = JSON.parse(
  (await rpc("tools/call", { name: "capy_create_thread", arguments: { message: "error frame" } })).result.content[0].text,
);
const beforeErrorStream = (await (await fetch("http://127.0.0.1:8799/__last")).json()).streamStats;
const afterError = JSON.parse(
  (
    await rpc("tools/call", {
      name: "capy_wait_thread",
      arguments: { threadId: erroredStream.threadId, timeoutSeconds: 30 },
    })
  ).result.content[0].text,
);
const afterErrorState = await (await fetch("http://127.0.0.1:8799/__last")).json();
note(`stream error frame -> reply=${JSON.stringify(afterError.reply)} streamRequests=${afterErrorState.streamStats.requests - beforeErrorStream.requests} polls=${afterErrorState.streamStats.statusPolls - beforeErrorStream.statusPolls}`);
if (!afterError.reply?.includes("acme/app#42")) throw new Error("error frame did not fall back to the reply");
if (afterErrorState.streamStats.requests - beforeErrorStream.requests !== 1) throw new Error("error frame caused a reconnect");
await fetch("http://127.0.0.1:8799/__config", { method: "POST", body: JSON.stringify({ streamError: false }) });

const sent = await rpc("tools/call", { name: "capy_send_message", arguments: { threadId: createdObj.threadId, text: "now open the PR" } });
note(`send_message -> ${JSON.stringify(JSON.parse(sent.result.content[0].text))}`);

const delegated = await rpc("tools/call", { name: "capy_delegate", arguments: { message: "second task", timeoutSeconds: 60 } });
const delObj = JSON.parse(delegated.result.content[0].text);
note(`delegate -> ${delObj.threadId} status=${delObj.status} reply=${JSON.stringify(delObj.reply)}`);
if (delObj.status !== "idle") throw new Error("delegate did not return terminal status");

const many = JSON.parse(
  (
    await rpc("tools/call", {
      name: "capy_delegate_many",
      arguments: { tasks: [{ message: "one" }, { message: "two" }], timeoutSeconds: 60 },
    })
  ).result.content[0].text,
);
note(`delegate_many -> count=${many.count} wallMs=${many.wallMs} replies=${many.results.map((r) => r.reply?.slice(0, 4)).join(",")}`);
if (many.count !== 2 || many.results.some((r) => !r.reply)) throw new Error("delegate_many did not return both replies");

const subagents = JSON.parse(
  (await rpc("tools/call", { name: "capy_subagents", arguments: { threadId: createdObj.threadId } })).result.content[0].text,
);
note(`subagents -> ${subagents.subagents.length} (${subagents.subagents[0]?.path} ${subagents.subagents[0]?.status})`);
if (subagents.subagents.length !== 1) throw new Error("subagents not listed");

const stopped = await rpc("tools/call", { name: "capy_stop_thread", arguments: { threadId: createdObj.threadId } });
const stoppedObj = JSON.parse(stopped.result.content[0].text);
note(`stop_thread -> stopped=${stoppedObj.stopped}`);
if (stoppedObj.stopped !== true) throw new Error("stop_thread did not stop");

const noKey = spawn(process.execPath, [BRIDGE], { env: { ...process.env, CAPY_API_KEY: "", CAPY_DEVICE_ID: "x", HOME: "/tmp/empty-home-no-key" }, stdio: ["pipe", "pipe", "pipe"] });
await new Promise((r) => noKey.stderr.once("data", r));
noKey.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "capy_get_thread", arguments: { threadId: "x" } } })}\n`);
const noKeyReply = await new Promise((r) => noKey.stdout.once("data", (d) => r(JSON.parse(String(d)))));
const noKeyErr = JSON.parse(noKeyReply.result.content[0].text).error;
note(`missing key -> code=${noKeyErr.code} nextAction=${noKeyErr.nextAction.kind}`);
if (!noKeyReply.result.isError) throw new Error("missing key should be an error");
if (noKeyErr.nextAction.kind !== "fix_setting") throw new Error("a missing key should be fix_setting");

const badArgs = await rpc("tools/call", {
  name: "capy_create_thread",
  arguments: { message: "x", deviceRoot: "/tmp/needs-a-project" },
});
const badArgsErr = JSON.parse(badArgs.result.content[0].text).error;
note(`bad arguments -> code=${badArgsErr.code} nextAction=${badArgsErr.nextAction.kind}`);
if (badArgsErr.nextAction.kind !== "fix_setting") throw new Error("bad arguments should be fix_setting");

const notFound = await rpc("tools/call", { name: "capy_get_thread", arguments: { threadId: "nope" } });
const notFoundErr = JSON.parse(notFound.result.content[0].text).error;
note(`unknown thread -> code=${notFoundErr.code} nextAction=${notFoundErr.nextAction.kind}`);
if (notFoundErr.code !== "capy/ThreadNotFound") throw new Error(`unexpected code ${notFoundErr.code}`);
if (notFoundErr.nextAction.kind !== "give_up") throw new Error("an unknown thread should be give_up");
noKey.kill();

note("ALL CHECKS PASSED");
server.kill();
process.exit(0);
