// Runs the whole suite: starts the mock API, waits for it, runs each test file, stops it.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const PORT = 8799;

const mock = spawn(process.execPath, [here("./mock-capy.mjs")], { stdio: ["ignore", "pipe", "pipe"] });
mock.stderr.on("data", (d) => process.stderr.write(d));

async function waitForMock() {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/__last`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("mock API did not start");
}

function run(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [here(file)], { stdio: "inherit" });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

let failed = 0;
try {
  await waitForMock();
  for (const file of ["./bridge.test.mjs", "./state.test.mjs", "./setup.test.mjs"]) {
    const code = await run(file);
    if (code !== 0) failed++;
  }
} finally {
  mock.kill();
}
process.exit(failed ? 1 : 0);
