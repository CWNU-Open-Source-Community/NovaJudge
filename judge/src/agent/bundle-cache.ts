import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { normalizeJudgeDataFileName, resolveJudgeDataPath } from "../protocol/index.js";

const READY_MARKER = ".novajudge-ready";

export interface BundleDownloadResult {
  buffer: Buffer;
  expectedSha256?: string;
}

export interface AcquiredBundle {
  dataDir: string;
  release: () => void;
}

function isSha256Hex(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

async function computeDirSize(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await computeDirSize(full);
    } else if (entry.isFile()) {
      const stat = await fs.stat(full).catch(() => null);
      if (stat) total += stat.size;
    }
  }
  return total;
}

export class ProblemBundleCache {
  private readonly problemsDir: string;
  private readonly maxBytes: number;
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly refCounts = new Map<string, number>();

  constructor(options: { cacheDir: string; maxBytes?: number }) {
    this.problemsDir = path.resolve(options.cacheDir, "problems");
    this.maxBytes = options.maxBytes ?? 20 * 1024 * 1024 * 1024;
  }

  private targetDir(problemId: number, dataVersion: string): string {
    if (!Number.isSafeInteger(problemId) || problemId <= 0) {
      throw new Error(`Invalid problemId: ${problemId}`);
    }
    if (!isSha256Hex(dataVersion)) {
      throw new Error(`Invalid dataVersion hash: ${dataVersion}`);
    }
    return path.join(this.problemsDir, String(problemId), dataVersion);
  }

  private async isReady(dir: string): Promise<boolean> {
    try {
      await fs.access(path.join(dir, READY_MARKER));
      return true;
    } catch {
      return false;
    }
  }

  private async touchMarker(dir: string): Promise<void> {
    const now = new Date();
    await fs.utimes(path.join(dir, READY_MARKER), now, now).catch(() => {});
  }

  private incrementRef(key: string) {
    this.refCounts.set(key, (this.refCounts.get(key) ?? 0) + 1);
  }

  private decrementRef(key: string) {
    const next = (this.refCounts.get(key) ?? 1) - 1;
    if (next <= 0) this.refCounts.delete(key);
    else this.refCounts.set(key, next);
  }

  async acquire(
    problemId: number,
    dataVersion: string,
    download: (problemId: number, version: string) => Promise<BundleDownloadResult>,
  ): Promise<AcquiredBundle> {
    const dir = this.targetDir(problemId, dataVersion);
    const key = `${problemId}:${dataVersion}`;

    this.incrementRef(key);
    try {
      if (await this.isReady(dir)) {
        await this.touchMarker(dir);
        return { dataDir: dir, release: () => this.decrementRef(key) };
      }

      let task = this.inFlight.get(key);
      if (!task) {
        task = this.downloadAndExtract(problemId, dataVersion, dir, download).finally(() => {
          if (this.inFlight.get(key) === task) this.inFlight.delete(key);
        });
        this.inFlight.set(key, task);
      }

      await task;
      await this.touchMarker(dir);
      void this.pruneIfNeeded().catch(() => {});
      return { dataDir: dir, release: () => this.decrementRef(key) };
    } catch (error) {
      this.decrementRef(key);
      throw error;
    }
  }

  private async downloadAndExtract(
    problemId: number,
    dataVersion: string,
    targetDir: string,
    download: (problemId: number, version: string) => Promise<BundleDownloadResult>,
  ): Promise<string> {
    const { buffer, expectedSha256 } = await download(problemId, dataVersion);
    if (expectedSha256) {
      const actualSha256 = createHash("sha256").update(buffer).digest("hex");
      if (actualSha256 !== expectedSha256.toLowerCase()) {
        throw new Error(
          `Problem #${problemId} bundle checksum mismatch (expected ${expectedSha256}, got ${actualSha256}).`,
        );
      }
    }

    const zip = await JSZip.loadAsync(buffer);
    const parent = path.dirname(targetDir);
    await fs.mkdir(parent, { recursive: true });
    const staging = path.join(parent, `.tmp-${dataVersion}-${randomUUID()}`);
    await fs.mkdir(staging, { recursive: true });

    try {
      for (const entry of Object.values(zip.files)) {
        if (entry.dir) continue;
        const unsafeName =
          (entry as typeof entry & { unsafeOriginalName?: string }).unsafeOriginalName ||
          entry.name;
        const safeRel = normalizeJudgeDataFileName(unsafeName);
        const dest = resolveJudgeDataPath(staging, safeRel);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        const content = await entry.async("nodebuffer");
        await fs.writeFile(dest, content, { flag: "wx" });
      }
      await fs.writeFile(path.join(staging, READY_MARKER), `${dataVersion}\n`, { flag: "wx" });

      try {
        await fs.rename(staging, targetDir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Another process or race may already have atomically placed targetDir.
        if ((code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM") && (await this.isReady(targetDir))) {
          return targetDir;
        }
        throw error;
      }
      return targetDir;
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  async estimateCacheBytes(): Promise<number> {
    return computeDirSize(this.problemsDir);
  }

  async pruneIfNeeded(): Promise<void> {
    let problemDirs;
    try {
      problemDirs = await fs.readdir(this.problemsDir, { withFileTypes: true });
    } catch {
      return;
    }

    const entries: Array<{ key: string; dir: string; size: number; lastUsedMs: number }> = [];
    let totalBytes = 0;

    for (const pDir of problemDirs) {
      if (!pDir.isDirectory()) continue;
      const pPath = path.join(this.problemsDir, pDir.name);
      const versions = await fs.readdir(pPath, { withFileTypes: true }).catch(() => []);
      for (const vDir of versions) {
        if (!vDir.isDirectory() || vDir.name.startsWith(".tmp-")) continue;
        const full = path.join(pPath, vDir.name);
        const markerStat = await fs.stat(path.join(full, READY_MARKER)).catch(() => null);
        const size = await computeDirSize(full);
        totalBytes += size;
        entries.push({
          key: `${pDir.name}:${vDir.name}`,
          dir: full,
          size,
          lastUsedMs: markerStat?.mtimeMs ?? 0,
        });
      }
    }

    if (totalBytes <= this.maxBytes) return;

    entries.sort((a, b) => a.lastUsedMs - b.lastUsedMs);
    for (const item of entries) {
      if (totalBytes <= this.maxBytes) break;
      if ((this.refCounts.get(item.key) ?? 0) > 0) continue;
      await fs.rm(item.dir, { recursive: true, force: true }).catch(() => {});
      totalBytes -= item.size;
    }
  }
}
