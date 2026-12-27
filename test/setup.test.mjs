// --setup: save a validated key at mode 600, refuse a bad one, never echo it.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BRIDGE = fileURLToPath(new URL("../src/capy-mcp.mjs", import.meta.url));
const note = (text) => process.stderr.write(`[setup] ${text}\n`);

function runSetup({ home, key }) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [BRIDGE, "--setup"], {
      env: { ...process.env, HOME: home, CAPY_API_URL: "http://127.0.0.1:8799/api/v1", CAPY_API_KEY: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    proc.stdout.on("data", (d) => (out += d));
    proc.stderr.on("data", (d) => (err += d));
    proc.on("close", (code) => resolve({ code, out, err }));
    proc.stdin.end(`${key}\n`);
  });
}

const good = mkdtempSync(join(tmpdir(), "capy-setup-good-"));
const ok = await runSetup({ home: good, key: "test-key" });
note(`good key -> exit=${ok.code} out=${JSON.stringify(ok.out.split("\n")[0])}`);
if (ok.code !== 0) throw new Error(`setup failed: ${ok.err}`);
const saved = join(good, ".config/capy/api-key");
if (readFileSync(saved, "utf8") !== "test-key") throw new Error("key not saved verbatim");
const mode = statSync(saved).mode & 0o777;
note(`saved file mode: ${mode.toString(8)}`);
if (mode !== 0o600) throw new Error(`expected mode 600, got ${mode.toString(8)}`);
if (ok.out.includes("test-key") || ok.err.includes("test-key")) throw new Error("the key was echoed");

// An existing key file with looser permissions must be tightened, not left readable.
const loose = mkdtempSync(join(tmpdir(), "capy-setup-loose-"));
const { mkdirSync, writeFileSync } = await import("node:fs");
mkdirSync(join(loose, ".config/capy"), { recursive: true });
writeFileSync(join(loose, ".config/capy/api-key"), "old-key", { mode: 0o644 });
const tightened = await runSetup({ home: loose, key: "test-key" });
const looseMode = statSync(join(loose, ".config/capy/api-key")).mode & 0o777;
note(`pre-existing 644 file -> exit=${tightened.code} mode after=${looseMode.toString(8)}`);
if (tightened.code !== 0 || looseMode !== 0o600) throw new Error("existing key file was not tightened to 600");

const bad = mkdtempSync(join(tmpdir(), "capy-setup-bad-"));
const refused = await runSetup({ home: bad, key: "wrong-key" });
note(`bad key -> exit=${refused.code} saved=${existsSync(join(bad, ".config/capy/api-key"))}`);
if (refused.code === 0) throw new Error("a refused key should exit non-zero");
if (existsSync(join(bad, ".config/capy/api-key"))) throw new Error("a refused key was saved");

note("SETUP CHECKS PASSED");
process.exit(0);
