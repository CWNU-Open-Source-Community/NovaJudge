import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const judgeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(judgeRoot, "src", "core", "testlib.h");
const destination = path.join(judgeRoot, "dist", "core", "testlib.h");

mkdirSync(path.dirname(destination), { recursive: true });
copyFileSync(source, destination);
