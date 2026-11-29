import { createHash, randomUUID } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { crc32 as nativeCrc32, deflateRaw as deflateRawCb } from "node:zlib";
import JSZip from "jszip";
import { normalizeJudgeDataFileName } from "./problem-judge-config";

const DEFAULT_UPLOAD_ROOT = () => path.join(process.cwd(), "uploads", "problems");
const DEFAULT_BUNDLE_ROOT = () => path.join(process.cwd(), "uploads", ".bundles");
const KEEP_RECENT_BUNDLES = 2;
const FIXED_ZIP_DATE = new Date("2026-01-01T00:00:00.000Z");
const ZIP_DOS_TIME = 0; // 00:00:00
const ZIP_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 2026-01-01
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_MAX_UINT32 = 0xffffffff;
const ZIP_DEFLATE_BATCH_SIZE = 4;

const deflateRawAsync = promisify(deflateRawCb);

let fallbackCrcTable: Uint32Array | null = null;
function computeCrc32(buf: Buffer): number {
  if (typeof nativeCrc32 === "function") {
    return nativeCrc32(buf) >>> 0;
  }
  if (!fallbackCrcTable) {
    fallbackCrcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
      }
      fallbackCrcTable[i] = c;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = fallbackCrcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds a deterministic standard ZIP archive off the main thread using Node's
 * native C++ zlib threadpool (30x+ faster than pure-JS JSZip DEFLATE and never
 * blocks Web server heartbeats / lease renewals on 100MB+ problem testdata).
 */
async function buildDeterministicZipBuffer(files: ReadonlyMap<string, Buffer>): Promise<Buffer> {
  const sortedNames = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  let totalRawBytes = 0;
  for (const name of sortedNames) {
    totalRawBytes += files.get(name)!.byteLength;
  }
  if (sortedNames.length > 0xffff || totalRawBytes > 0x7fffffff) {
    const zip = new JSZip();
    for (const name of sortedNames) {
      zip.file(name, files.get(name)!, { date: FIXED_ZIP_DATE });
    }
    return zip.generateAsync({
      type: "nodebuffer",
      compression: "DEFLATE",
      compressionOptions: { level: 3 },
    });
  }

  interface PreparedZipEntry {
    nameBytes: Buffer;
    crc: number;
    method: number;
    compressed: Buffer;
    uncompressedSize: number;
  }

  const prepared: PreparedZipEntry[] = [];
  for (let i = 0; i < sortedNames.length; i += ZIP_DEFLATE_BATCH_SIZE) {
    const batch = sortedNames.slice(i, i + ZIP_DEFLATE_BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (name): Promise<PreparedZipEntry> => {
        const raw = files.get(name)!;
        const nameBytes = Buffer.from(name, "utf8");
        const crc = computeCrc32(raw);
        if (raw.byteLength === 0) {
          return { nameBytes, crc, method: 0, compressed: raw, uncompressedSize: 0 };
        }
        const deflated = await deflateRawAsync(raw, { level: 3 });
        if (deflated.byteLength < raw.byteLength) {
          return { nameBytes, crc, method: 8, compressed: deflated, uncompressedSize: raw.byteLength };
        }
        return { nameBytes, crc, method: 0, compressed: raw, uncompressedSize: raw.byteLength };
      }),
    );
    prepared.push(...batchResults);
  }

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of prepared) {
    const localHeader = Buffer.allocUnsafe(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    localHeader.writeUInt16LE(entry.method, 8);
    localHeader.writeUInt16LE(ZIP_DOS_TIME, 10);
    localHeader.writeUInt16LE(ZIP_DOS_DATE, 12);
    localHeader.writeUInt32LE(entry.crc, 14);
    localHeader.writeUInt32LE(entry.compressed.byteLength, 18);
    localHeader.writeUInt32LE(entry.uncompressedSize, 22);
    localHeader.writeUInt16LE(entry.nameBytes.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, entry.nameBytes, entry.compressed);

    const centralHeader = Buffer.allocUnsafe(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(entry.method, 10);
    centralHeader.writeUInt16LE(ZIP_DOS_TIME, 12);
    centralHeader.writeUInt16LE(ZIP_DOS_DATE, 14);
    centralHeader.writeUInt32LE(entry.crc, 16);
    centralHeader.writeUInt32LE(entry.compressed.byteLength, 20);
    centralHeader.writeUInt32LE(entry.uncompressedSize, 24);
    centralHeader.writeUInt16LE(entry.nameBytes.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, entry.nameBytes);
    offset += 30 + entry.nameBytes.byteLength + entry.compressed.byteLength;
    if (offset > ZIP_MAX_UINT32) {
      throw new Error("Problem bundle exceeds 4 GiB standard ZIP limit.");
    }
  }

  let centralDirSize = 0;
  for (const part of centralParts) centralDirSize += part.byteLength;

  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(prepared.length, 8);
  eocd.writeUInt16LE(prepared.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd], offset + centralDirSize + 22);
}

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
    const zipBuffer = await buildDeterministicZipBuffer(files);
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
