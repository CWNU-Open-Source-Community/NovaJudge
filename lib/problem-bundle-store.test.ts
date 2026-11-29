import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import JSZip from "jszip";
import {
  computeFilesDataVersion,
  createLocalDiskBundleStore,
  isValidDataVersion,
} from "./problem-bundle-store";

async function setupStore(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "novajudge-bundle-test-"));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const uploadRoot = path.join(root, "problems");
  const bundleRoot = path.join(root, ".bundles");
  const store = createLocalDiskBundleStore({ uploadRoot, bundleRoot });
  return { root, uploadRoot, bundleRoot, store };
}

test("computeFilesDataVersion matches disk scan and changes when any file changes", async (t) => {
  const { uploadRoot, store } = await setupStore(t);
  const dataDir = path.join(uploadRoot, "10", "data");
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, "1.in"), "1 2\n");
  await fs.writeFile(path.join(dataDir, "1.out"), "3\n");
  await fs.writeFile(path.join(dataDir, ".hidden-temp"), "ignored");

  const disk = await store.computeProblemDataVersion(10);
  assert.ok(disk);
  assert.equal(disk.fileCount, 2);
  assert.ok(isValidDataVersion(disk.version));

  const mem = computeFilesDataVersion(new Map([
    ["1.out", Buffer.from("3\n")],
    ["1.in", Buffer.from("1 2\n")],
  ]));
  assert.equal(mem, disk.version);

  await fs.writeFile(path.join(dataDir, "1.out"), "4\n");
  const changed = await store.computeProblemDataVersion(10);
  assert.ok(changed);
  assert.notEqual(changed.version, disk.version);
});

test("resolveBundle streams verified ZIP archive and rejects invalid or stale versions", async (t) => {
  const { uploadRoot, store } = await setupStore(t);
  const dataDir = path.join(uploadRoot, "12", "data");
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, "1.in"), "hello\n");
  await fs.writeFile(path.join(dataDir, "problem.yml"), "type: default\n");

  const built = await store.ensureBundle(12);
  assert.ok(built);

  const resolved = await store.resolveBundle(12, built.version);
  assert.ok(resolved && resolved.kind === "stream");

  const chunks: Uint8Array[] = [];
  const reader = resolved.createWebStream().getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  assert.equal(bytes.byteLength, resolved.contentLength);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), resolved.sha256);

  const zip = await JSZip.loadAsync(bytes);
  assert.equal(await zip.file("1.in")?.async("text"), "hello\n");
  assert.equal(await zip.file("problem.yml")?.async("text"), "type: default\n");

  assert.equal(await store.resolveBundle(12, "../evil"), null);
  assert.equal(await store.resolveBundle(12, "0".repeat(64)), null);
});

test("keeps only the 2 most recent bundles and invalidates cleanly", async (t) => {
  const { uploadRoot, bundleRoot, store } = await setupStore(t);
  const dataDir = path.join(uploadRoot, "20", "data");
  await fs.mkdir(dataDir, { recursive: true });

  const versions: string[] = [];
  for (let i = 1; i <= 3; i++) {
    await fs.writeFile(path.join(dataDir, "1.in"), `v${i}\n`);
    const b = await store.ensureBundle(20);
    assert.ok(b);
    versions.push(b.version);
    await new Promise((r) => setTimeout(r, 15));
  }

  const remaining = (await fs.readdir(path.join(bundleRoot, "20"))).filter((f) => f.endsWith(".zip"));
  assert.equal(remaining.length, 2);
  assert.ok(remaining.includes(`${versions[2]}.zip`));

  await store.invalidateProblemBundles(20);
  await assert.rejects(fs.access(path.join(bundleRoot, "20")));
});

test("native zlib bundle builder handles empty, compressible, incompressible, and nested UTF-8 files deterministically", async (t) => {
  const { uploadRoot, store } = await setupStore(t);
  const dataDir = path.join(uploadRoot, "33", "data");
  await fs.mkdir(path.join(dataDir, "sub"), { recursive: true });
  const compressible = "novajudge-test-line-0123456789\n".repeat(2000);
  const incompressible = Buffer.from([0x1f, 0x8b, 0x08, 0x99, 0xab, 0xcd, 0xef, 0x42, 0x11, 0x73]);
  await fs.writeFile(path.join(dataDir, "empty.out"), "");
  await fs.writeFile(path.join(dataDir, "big.in"), compressible);
  await fs.writeFile(path.join(dataDir, "raw.bin"), incompressible);
  await fs.writeFile(path.join(dataDir, "sub", "测试.txt"), "utf8-ok");

  const first = await store.ensureBundle(33);
  assert.ok(first);
  const bytes = await fs.readFile(first.filePath);
  const zip = await JSZip.loadAsync(bytes);

  assert.equal(await zip.file("empty.out")?.async("text"), "");
  assert.equal(await zip.file("big.in")?.async("text"), compressible);
  assert.deepEqual(await zip.file("raw.bin")?.async("nodebuffer"), incompressible);
  assert.equal(await zip.file("sub/测试.txt")?.async("text"), "utf8-ok");

  // Rebuilding from scratch produces byte-identical SHA-256
  await store.invalidateProblemBundles(33);
  const second = await store.ensureBundle(33);
  assert.ok(second);
  assert.equal(second.sha256, first.sha256);
});
