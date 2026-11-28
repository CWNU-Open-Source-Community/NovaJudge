import { createHash, randomUUID } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import JSZip from "jszip";
import { normalizeJudgeDataFileName } from "./problem-judge-config";

const DEFAULT_UPLOAD_ROOT = () => path.join(process.cwd(), "uploads", "problems");
const DEFAULT_BUNDLE_ROOT = () => path.join(process.cwd(), "uploads", ".bundles");
const KEEP_RECENT_BUNDLES = 2;
const FIXED_ZIP_DATE = new Date("2026-01-01T00:00:00.000Z");

export type ProblemBundleResolution =
  | {
      kind: "stream";
      filePath: string;
      contentLength: number;
      sha256: string;
      createWebStream: () => ReadableStream<Uint8Array>;
    }
  | {
      kind: "redirect";
      url: string;
      sha256: string;
    };

export interface ProblemBundleStore {
  computeProblemDataVersion(problemId: number): Promise<{ version: string; fileCount: number } | null>;
  ensureBundle(problemId: number, expectedVersion?: string): Promise<{ version: string; filePath: string; sha256: string; contentLength: number } | null>;
  resolveBundle(problemId: number, version: string): Promise<ProblemBundleResolution | null>;
  invalidateProblemBundles(problemId: number): Promise<void>;
}

export function isValidDataVersion(version: unknown): version is string {
  return typeof version === "string" && /^[a-f0-9]{64}$/.test(version);
}

/**
 * Computes a deterministic SHA-256 content version over all normalized relative data files.
 * Identical on disk and in-memory maps.
 */
export function computeFilesDataVersion(files: ReadonlyMap<string, Buffer>): string | null {
  const entries: Array<[string, Buffer]> = [];
  for (const [rawName, buffer] of files) {
    const normalized = normalizeJudgeDataFileName(rawName);
    entries.push([normalized, buffer]);
  }
  if (entries.length === 0) return null;

  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const hash = createHash("sha256");
  hash.update("novajudge-problem-data-v1\n");
  for (const [name, content] of entries) {
    hash.update(name);
    hash.update("\0");
    hash.update(String(content.byteLength));
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function assertPositiveProblemId(problemId: number) {
  if (!Number.isSafeInteger(problemId) || problemId <= 0 || problemId > 2147483647) {
    throw new Error(`Invalid problemId: ${problemId}`);
  }
}

async function collectDataFiles(dataDir: string, prefix = ""): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  let entries;
  try {
    entries = await fs.readdir(dataDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw error;
  }

  for (const entry of entries) {
    // Ignore hidden temp files such as .problem-*.yml or legacy .judge-cache artifacts.
    if (entry.name.startsWith(".")) continue;
    const fullPath = path.join(dataDir, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const nested = await collectDataFiles(fullPath, relative);
      for (const [key, value] of nested) result.set(key, value);
    } else if (entry.isFile()) {
      result.set(normalizeJudgeDataFileName(relative), await fs.readFile(fullPath));
    }
  }
  return result;
}

async function readZipSidecar(zipPath: string): Promise<{ sha256: string; contentLength: number } | null> {
  try {
    const [sha256Raw, stat] = await Promise.all([
      fs.readFile(`${zipPath}.sha256`, "utf8"),
      fs.stat(zipPath),
    ]);
    const sha256 = sha256Raw.trim();
    if (!isValidDataVersion(sha256) || !stat.isFile() || stat.size <= 0) return null;
    return { sha256, contentLength: stat.size };
  } catch {
    return null;
  }
}

export function createLocalDiskBundleStore(options?: {
  uploadRoot?: string;
  bundleRoot?: string;
}): ProblemBundleStore {
  const getUploadRoot = () => path.resolve(options?.uploadRoot ?? DEFAULT_UPLOAD_ROOT());
  const getBundleRoot = () => path.resolve(options?.bundleRoot ?? DEFAULT_BUNDLE_ROOT());
  const inFlight = new Map<string, Promise<{ version: string; filePath: string; sha256: string; contentLength: number } | null>>();

  function problemDataDir(problemId: number) {
    assertPositiveProblemId(problemId);
    return path.join(getUploadRoot(), String(problemId), "data");
  }

  function problemBundleDir(problemId: number) {
    assertPositiveProblemId(problemId);
    return path.join(getBundleRoot(), String(problemId));
  }

  async function pruneOldBundles(dir: string, keepVersion: string) {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const zips: Array<{ name: string; version: string; mtimeMs: number }> = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".zip")) continue;
        const version = entry.name.slice(0, -4);
        if (!isValidDataVersion(version)) continue;
        const stat = await fs.stat(path.join(dir, entry.name)).catch(() => null);
        if (stat) zips.push({ name: entry.name, version, mtimeMs: stat.mtimeMs });
      }
      zips.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const keep = new Set<string>([keepVersion]);
      for (const item of zips) {
        if (keep.size >= KEEP_RECENT_BUNDLES) break;
        keep.add(item.version);
      }
      for (const item of zips) {
        if (keep.has(item.version)) continue;
        await fs.rm(path.join(dir, item.name), { force: true }).catch(() => {});
        await fs.rm(path.join(dir, `${item.name}.sha256`), { force: true }).catch(() => {});
      }
    } catch {
      // Best-effort cleanup.
    }
  }

  async function buildBundleFromDisk(problemId: number) {
    const files = await collectDataFiles(problemDataDir(problemId));
    const version = computeFilesDataVersion(files);
    if (!version) return null;

    const dir = problemBundleDir(problemId);
    const zipPath = path.join(dir, `${version}.zip`);
    const existing = await readZipSidecar(zipPath);
    if (existing) {
      return { version, filePath: zipPath, ...existing };
    }

    await fs.mkdir(dir, { recursive: true });
    const zip = new JSZip();
    const sortedNames = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of sortedNames) {
      zip.file(name, files.get(name)!, { date: FIXED_ZIP_DATE });
    }
    const zipBuffer = await zip.generateAsync({
      type: "nodebuffer",
      compression: "DEFLATE",
      compressionOptions: { level: 6 },
    });
    const sha256 = createHash("sha256").update(zipBuffer).digest("hex");

    const tempZip = path.join(dir, `.${version}.${randomUUID()}.zip.tmp`);
    const tempSha = path.join(dir, `.${version}.${randomUUID()}.sha256.tmp`);
    try {
      await fs.writeFile(tempZip, zipBuffer, { flag: "wx" });
      await fs.writeFile(tempSha, `${sha256}\n`, { flag: "wx" });
      await fs.rename(tempZip, zipPath);
      await fs.rename(tempSha, `${zipPath}.sha256`);
    } finally {
      await fs.rm(tempZip, { force: true }).catch(() => {});
      await fs.rm(tempSha, { force: true }).catch(() => {});
    }

    await pruneOldBundles(dir, version);
    return { version, filePath: zipPath, sha256, contentLength: zipBuffer.byteLength };
  }

  return {
    async computeProblemDataVersion(problemId: number) {
      const files = await collectDataFiles(problemDataDir(problemId));
      const version = computeFilesDataVersion(files);
      if (!version) return null;
      return { version, fileCount: files.size };
    },

    async ensureBundle(problemId: number, expectedVersion?: string) {
      assertPositiveProblemId(problemId);
      if (expectedVersion) {
        if (!isValidDataVersion(expectedVersion)) return null;
        const zipPath = path.join(problemBundleDir(problemId), `${expectedVersion}.zip`);
        const existing = await readZipSidecar(zipPath);
        if (existing) {
          return { version: expectedVersion, filePath: zipPath, ...existing };
        }
      }

      const key = `${problemId}:${expectedVersion ?? "latest"}`;
      let task = inFlight.get(key);
      if (!task) {
        task = buildBundleFromDisk(problemId).finally(() => {
          if (inFlight.get(key) === task) inFlight.delete(key);
        });
        inFlight.set(key, task);
      }
      const built = await task;
      if (!built) return null;
      if (expectedVersion && built.version !== expectedVersion) return null;
      return built;
    },

    async resolveBundle(problemId: number, version: string) {
      if (!isValidDataVersion(version)) return null;
      const bundle = await this.ensureBundle(problemId, version);
      if (!bundle) return null;
      return {
        kind: "stream",
        filePath: bundle.filePath,
        contentLength: bundle.contentLength,
        sha256: bundle.sha256,
        createWebStream: () =>
          Readable.toWeb(createReadStream(bundle.filePath)) as unknown as ReadableStream<Uint8Array>,
      };
    },

    async invalidateProblemBundles(problemId: number) {
      assertPositiveProblemId(problemId);
      await fs.rm(problemBundleDir(problemId), { recursive: true, force: true });
    },
  };
}

export const defaultProblemBundleStore = createLocalDiskBundleStore();

/**
 * Recomputes problem data version from disk, writes/updates the immutable bundle archive,
 * and persists dataVersion + dataUpdatedAt on the Problem row.
 */
export async function syncProblemDataVersion(
  problemId: number,
  options?: {
    store?: ProblemBundleStore;
    updateProblem?: (data: { dataVersion: string | null; dataUpdatedAt: Date | null }) => Promise<unknown>;
  },
): Promise<string | null> {
  const store = options?.store ?? defaultProblemBundleStore;
  const bundle = await store.ensureBundle(problemId);
  const nextVersion = bundle?.version ?? null;
  const updatedAt = nextVersion ? new Date() : null;

  if (options?.updateProblem) {
    await options.updateProblem({ dataVersion: nextVersion, dataUpdatedAt: updatedAt });
  } else {
    const { prisma } = await import("./prisma");
    await prisma.problem.update({
      where: { id: problemId },
      data: { dataVersion: nextVersion, dataUpdatedAt: updatedAt },
    });
  }
  return nextVersion;
}
