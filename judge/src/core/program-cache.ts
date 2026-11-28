import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveJudgeDataPath } from "../protocol/problem-config.js";
import { GoJudgeClient } from "./sandbox-client.js";

export type JudgeProgramRole = "checker" | "interactor" | "communicator";

export interface LocalProgramCompilerOptions {
  judgeUrl: string;
  /** Local per-node cache directory (never inside shared problem data directories). */
  cacheDir: string;
  /** Optional architecture/toolchain discriminator to prevent cross-environment binary reuse. */
  toolchainKey?: string;
  testlibPath?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TESTLIB_PATH = fileURLToPath(new URL("./testlib.h", import.meta.url));

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function readCachedBinary(cachePath: string, fingerprint: string): Promise<Buffer | undefined> {
  try {
    const entry = JSON.parse(await fs.readFile(cachePath, "utf8")) as {
      fingerprint?: unknown;
      checksum?: unknown;
      executable?: unknown;
    };
    if (entry?.fingerprint !== fingerprint || typeof entry.executable !== "string") return undefined;
    const binary = Buffer.from(entry.executable, "base64");
    if (binary.length && sha256(binary) === entry.checksum) return binary;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  return undefined;
}

async function saveCachedBinary(cachePath: string, fingerprint: string, binary: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(cachePath), { recursive: true });
  const temporary = `${cachePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(
      temporary,
      JSON.stringify({
        fingerprint,
        checksum: sha256(binary),
        executable: binary.toString("base64"),
      }),
      { flag: "wx" },
    );
    await fs.rename(temporary, cachePath);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/**
 * Compiles judge helper programs (checker / interactor / communicator) with a purely local
 * node-owned binary cache. Every caller still gets its own disposable go-judge fileId.
 */
export function createLocalJudgeProgramCompiler(options: LocalProgramCompilerOptions) {
  const client = new GoJudgeClient({
    judgeUrl: options.judgeUrl,
    fetch: options.fetch,
    requestTimeoutMs: options.timeoutMs,
  });
  const pending = new Map<string, Promise<Buffer>>();
  const testlibPath = options.testlibPath ?? DEFAULT_TESTLIB_PATH;
  const programsCacheDir = path.resolve(options.cacheDir, "programs");
  const envKey = options.toolchainKey ?? `${process.platform}-${process.arch}-${os.endianness()}-${client.baseUrl}`;

  return async function compileJudgeProgram(
    dataDir: string,
    sourceName: string,
    binaryName: JudgeProgramRole = "checker",
  ): Promise<string> {
    const sourcePath = resolveJudgeDataPath(dataDir, sourceName);
    const [source, testlib] = await Promise.all([
      fs.readFile(sourcePath, "utf8").catch(() => {
        throw new Error(`${binaryName} file not found: ${sourceName}`);
      }),
      fs.readFile(testlibPath, "utf8").catch(() => {
        throw new Error("System Error: testlib.h not found on judge node.");
      }),
    ]);

    const command = {
      args: ["/usr/bin/g++", `${binaryName}.cpp`, "-o", binaryName, "-O2", "-std=c++23"],
      env: ["PATH=/usr/bin:/bin"],
      files: [
        { content: "" },
        { name: "stdout", max: 1_000_000 },
        { name: "stderr", max: 1_000_000 },
      ],
      cpuLimit: 10_000_000_000,
      clockLimit: 30_000_000_000,
      memoryLimit: 1024 * 1024 * 1024,
      procLimit: 50,
      copyIn: {
        [`${binaryName}.cpp`]: { content: source },
        "testlib.h": { content: testlib },
      },
      copyOut: ["stdout", "stderr"],
      copyOutCached: [binaryName],
    };

    // Content-addressed by actual source + testlib + compiler command + local toolchain key.
    // Reusing identical checkers across problem data versions gets an automatic cache hit.
    const fingerprint = sha256(JSON.stringify([2, envKey, binaryName, command]));
    const cachePath = path.join(programsCacheDir, `${binaryName}-${fingerprint}.json`);

    let compilation = pending.get(fingerprint);
    if (!compilation) {
      compilation = (async () => {
        const cached = await readCachedBinary(cachePath, fingerprint);
        if (cached) return cached;

        const envTimeout = Number(process.env.GO_JUDGE_REQUEST_TIMEOUT_MS);
        const timeoutMs = options.timeoutMs ??
          (Number.isFinite(envTimeout) && envTimeout > 0 ? Math.floor(envTimeout) : 120_000);

        const request = options.fetch ?? fetch;
        let response: Response;
        try {
          response = await request(`${client.baseUrl}/run`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cmd: [command] }),
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          if (error instanceof Error && error.name === "TimeoutError") {
            throw new Error(`Judge server request timed out after ${timeoutMs} ms.`);
          }
          throw error;
        }
        if (!response.ok) {
          throw new Error(`Judge Server Error: ${response.statusText}`);
        }
        const [result] = (await response.json()) as Array<{
          status?: string;
          fileIds?: Record<string, string>;
          files?: Record<string, string>;
          fileError?: { message?: string }[];
        }>;
        const fileId = result?.fileIds?.[binaryName];
        try {
          if (result?.status !== "Accepted") {
            const fileError = Array.isArray(result?.fileError)
              ? result.fileError.map((item) => item.message).filter(Boolean).join("; ")
              : "";
            throw new Error(result?.files?.stderr || fileError || result?.files?.stdout || `${binaryName} compile failed`);
          }
          if (!fileId) {
            throw new Error(`${binaryName} compilation produced no executable.`);
          }
          const binary = await client.downloadFile(fileId, binaryName);
          if (!binary.length) {
            throw new Error(`${binaryName} compilation produced an empty executable.`);
          }
          await saveCachedBinary(cachePath, fingerprint, binary);
          return binary;
        } finally {
          if (fileId) await client.deleteFile(fileId);
        }
      })();
      pending.set(fingerprint, compilation);
    }

    let binary: Buffer;
    try {
      binary = await compilation;
    } finally {
      if (pending.get(fingerprint) === compilation) {
        pending.delete(fingerprint);
      }
    }

    return client.uploadFile(binary, binaryName);
  };
}
