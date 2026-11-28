import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import JSZip from "jszip";
import { ProblemBundleCache } from "./bundle-cache.js";

async function makeZip(files: Record<string, string>): Promise<{ buffer: Buffer; sha256: string }> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  const buffer = await zip.generateAsync({ type: "nodebuffer" });
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  return { buffer, sha256 };
}

test("bundle cache deduplicates concurrent downloads, verifies SHA256, and hits cache afterward", async (t: TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "novajudge-bcache-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const cache = new ProblemBundleCache({ cacheDir: root });
  const version = "a".repeat(64);
  const { buffer, sha256 } = await makeZip({ "1.in": "2 3\n", "1.out": "5\n" });

  let downloads = 0;
  const download = async () => {
    downloads++;
    await new Promise((r) => setTimeout(r, 20));
    return { buffer, expectedSha256: sha256 };
  };

  const results = await Promise.all([
    cache.acquire(101, version, download),
    cache.acquire(101, version, download),
    cache.acquire(101, version, download),
  ]);
  assert.equal(downloads, 1);
  assert.equal(await fs.readFile(path.join(results[0].dataDir, "1.in"), "utf8"), "2 3\n");
  for (const r of results) r.release();

  const cached = await cache.acquire(101, version, download);
  assert.equal(downloads, 1);
  cached.release();
});

test("bundle cache rejects checksum mismatch and zip-slip traversal paths", async (t: TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "novajudge-bcache-sec-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const cache = new ProblemBundleCache({ cacheDir: root });
  const { buffer } = await makeZip({ "1.in": "ok" });

  await assert.rejects(
    cache.acquire(102, "b".repeat(64), async () => ({
      buffer,
      expectedSha256: "0".repeat(64),
    })),
    /checksum mismatch/,
  );

  const evilZip = new JSZip();
  evilZip.file("../escape.txt", "boom");
  const evilBuffer = await evilZip.generateAsync({ type: "nodebuffer" });
  const evilSha = createHash("sha256").update(evilBuffer).digest("hex");

  await assert.rejects(
    cache.acquire(103, "c".repeat(64), async () => ({
      buffer: evilBuffer,
      expectedSha256: evilSha,
    })),
    /Invalid relative data file path/,
  );
});

test("LRU eviction never removes a bundle currently held by an active job", async (t: TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "novajudge-bcache-lru-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const cache = new ProblemBundleCache({ cacheDir: root, maxBytes: 100 });
  const bigA = await makeZip({ "1.in": "A".repeat(200) });
  const bigB = await makeZip({ "1.in": "B".repeat(200) });

  const held = await cache.acquire(1, "1".repeat(64), async () => ({
    buffer: bigA.buffer,
    expectedSha256: bigA.sha256,
  }));
  const second = await cache.acquire(2, "2".repeat(64), async () => ({
    buffer: bigB.buffer,
    expectedSha256: bigB.sha256,
  }));
  second.release();

  await cache.pruneIfNeeded();
  // Held bundle must survive even though total size > maxBytes.
  await fs.access(path.join(held.dataDir, "1.in"));
  held.release();
});
