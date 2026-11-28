import { readdirSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const judgeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function findTests(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return findTests(full);
    return /\.test\.(ts|mjs)$/.test(entry.name) ? [full] : [];
  });
}

const tests = findTests(path.join(judgeRoot, "src")).sort();
const result = spawnSync(process.execPath, ["--import", "tsx", "--test", ...tests], {
  cwd: judgeRoot,
  stdio: "inherit",
  windowsHide: true,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
