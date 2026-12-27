// Minimal stand-in for api.capy.ai used to test the bridge end to end.
import { createServer } from "node:http";

const threads = new Map();
let polls = new Map();
let lastCreate = null;
const streamStats = { requests: 0, drops: 0, resumes: 0, uploads: [], statusPolls: 0, modelCalls: 0, projectCalls: 0 };
let streamsDisabled = false;
let streamErrors = false;

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "GET" && url.pathname === "/__last") return send(200, { lastCreate, streamStats });
    // The presigned PUT carries no Authorization header, matching the real upload flow.
    if (req.method === "POST" && url.pathname === "/__config") {
      const config = JSON.parse(body);
      streamsDisabled = config.disableStreams === true;
      streamErrors = config.streamError === true;
      return send(200, { streamsDisabled, streamErrors });
    }
    if (req.method === "PUT" && url.pathname.startsWith("/upload/")) {
      streamStats.uploads.push({ fileId: url.pathname.slice("/upload/".length), bytes: Buffer.byteLength(body), contentType: req.headers["content-type"] });
      return send(200, {});
    }
    if (req.headers.authorization !== "Bearer test-key") return send(401, { error: { code: "capy/Unauthorized" } });

    if (req.method === "POST" && url.pathname === "/api/v1/files") {
      const asked = JSON.parse(body).files || [];
      return send(200, {
        targets: asked.map((f, i) => ({
          fileId: `file_${i + 1}`,
          url: `http://127.0.0.1:${server.address().port}/upload/file_${i + 1}`,
          expiresAt: "2026-12-26T23:59:59Z",
        })),
      });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/models") {
      streamStats.modelCalls++;
      return send(200, {
        default: { modelId: "particle/particle-1", source: "org", skipped: [] },
        items: [
          { id: "particle/particle-1", name: "Particle-1", billing: "Capy API", route: "capy", reasoningModes: ["high"], fast: true, pro: false },
          { id: "acme/heavy", name: "Heavy", billing: "Capy API", route: "capy", reasoningModes: ["high", "max"], fast: false, pro: true },
        ],
      });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/projects") {
      streamStats.projectCalls++;
      return send(200, { items: [{ id: "proj_1", name: "newgenGitHb", code: "NGG", repositories: [{ fullName: "acme/app" }] }] });
    }
    if (req.method === "POST" && url.pathname === "/api/v1/threads") {
      const req_ = JSON.parse(body);
      lastCreate = req_;
      const id = `thr_${threads.size + 1}`;
      threads.set(id, { id, projectId: req_.projectId ?? null, title: req_.title ?? req_.message.slice(0, 40), status: "working" });
      polls.set(id, 0);
      return send(200, threads.get(id));
    }
    const subs = url.pathname.match(/^\/api\/v1\/threads\/([^/]+)\/subagents$/);
    if (subs && req.method === "GET") {
      const t = threads.get(subs[1]);
      if (!t) return send(404, { error: { code: "capy/ThreadNotFound" } });
      return send(200, {
        items: [
          { id: "sub_1", threadId: t.id, parentId: t.id, subagentPath: "1", title: "read the parser", status: "working", archived: false },
        ],
        cursor: null,
      });
    }

    const interrupt = url.pathname.match(/^\/api\/v1\/threads\/([^/]+)\/interrupt$/);
    if (interrupt && req.method === "POST") {
      const t = threads.get(interrupt[1]);
      if (!t) return send(404, { error: { code: "capy/ThreadNotFound" } });
      streamStats.interrupts = (streamStats.interrupts || 0) + 1;
      t.status = "idle";
      return send(200, { admitted: true, deduped: false });
    }

    const stream = url.pathname.match(/^\/api\/v1\/threads\/([^/]+)\/stream$/);
    if (stream && req.method === "GET") {
      const t = threads.get(stream[1]);
      if (!t) return send(404, { error: { code: "capy/ThreadNotFound" } });
      streamStats.requests++;
      if (streamsDisabled) return send(503, { error: { code: "capy/StreamUnavailable" } });
      if (streamErrors) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": keepalive\n\n");
        res.write('event: error\ndata: {"code":"internal","message":"boom"}\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      // The first connection drops after one frame, so the client must resume with Last-Event-ID.
      if (!req.headers["last-event-id"]) {
        res.write(`event: transcript\nid: 1\ndata: ${JSON.stringify({ id: "m1", source: "user", text: "do the thing", createdAt: "2026-12-08T00:00:00Z" })}\n\n`);
        setTimeout(() => {
          streamStats.drops++;
          res.destroy();
        }, 20);
        return;
      }
      streamStats.resumes++;
      const payload = JSON.stringify({ id: "m2", source: "assistant", text: "Done: opened acme/app#42.", createdAt: "2026-12-08T00:01:00Z" });
      res.write(`event: transcript\nid: 2\ndata: ${payload.slice(0, 20)}\ndata: ${payload.slice(20)}\n\n`);
      res.write(`event: done\ndata: {}\n\n`);
      t.status = "idle";
      res.end();
      return;
    }

    const m = url.pathname.match(/^\/api\/v1\/threads\/([^/]+)(\/messages|\/message)?$/);
    if (m) {
      const id = m[1];
      const t = threads.get(id);
      if (!t) return send(404, { error: { code: "capy/ThreadNotFound" } });
      if (!m[2] && req.method === "GET") {
        streamStats.statusPolls++;
        const n = (polls.get(id) || 0) + 1;
        polls.set(id, n);
        if (n >= 2) t.status = "idle";
        return send(200, { ...t, needsYou: false });
      }
      if (m[2] === "/messages" && req.method === "GET") {
        return send(200, {
          items: [
            { id: "m1", source: "user", text: "do the thing", createdAt: "2026-12-08T00:00:00Z" },
            { id: "m2", source: "assistant", text: "Done: opened acme/app#42.", createdAt: "2026-12-08T00:01:00Z" },
          ],
          cursor: null,
          beforeCursor: null,
        });
      }
      if (m[2] === "/message" && req.method === "POST") {
        polls.set(id, 0);
        t.status = "working";
        const sent = JSON.parse(body);
        streamStats.lastMessageFiles = sent.files || [];
        return send(200, { messageId: "m3", admitted: true, deduped: false });
      }
    }
    send(404, { error: { code: "not_found" } });
  });
});

server.listen(Number(process.env.PORT || 8799), "127.0.0.1", () => {
  process.stdout.write(`mock listening on ${server.address().port}\n`);
});
