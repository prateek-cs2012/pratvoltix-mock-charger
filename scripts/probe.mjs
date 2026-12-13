import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Runs the raw OCPP probe from source. Relative --file / --known-gaps / --report paths resolve from
// the directory where pnpm was started. stdin is inherited so frames can be piped or typed.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsx = path.join(root, "apps/probe/node_modules/.bin/tsx");
const child = spawn(tsx, [path.join(root, "apps/probe/src/main.ts"), ...process.argv.slice(2)], {
  cwd: process.env.INIT_CWD || process.cwd(),
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
