import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalJudgeProgramCompiler } from "./program-cache.js";

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "novajudge-local-cache-test-"));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true });
  });
  const dataDir = path.join(root, "problem-data");
  const cacheDir = path.join(root, "node-cache");
  const sourcePath = path.join(dataDir, "judge.cpp");
  const testlibPath = path.join(root, "testlib.h");
  await fs.mkdir(dataDir);
  await fs.writeFile(sourcePath, "source-v1");
  await fs.writeFile(testlibPath, "header-v1");
  const files = new Map<string, Buffer>();
  let serial = 0;
  const state = {
    compiles: 0,
    uploads: 0,
    failCompile: false,
    missingExecutable: false,
    failDownload: false,
    failUpload: false,
  };
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/run") {
      state.compiles++;
      await delay(10);
      init?.signal?.throwIfAborted();
      const { cmd: [command] } = JSON.parse(String(init?.body));
      if (state.failCompile) {
        return Response.json([{ status: "Nonzero Exit Status", files: { stderr: "syntax error" } }]);
      }
      if (state.missingExecutable) {
        return Response.json([{ status: "Accepted", fileIds: {} }]);
      }
      const name = command.copyOutCached[0];
      const id = `compiled-${++serial}`;
      files.set(id, Buffer.concat([Buffer.from([0, 255, 128]), Buffer.from(JSON.stringify(command.copyIn))]));
      return Response.json([{ status: "Accepted", fileIds: { [name]: id } }]);
    }
    if (url.pathname === "/file" && init?.method === "POST") {
      if (state.failUpload) return new Response(null, { status: 503, statusText: "Unavailable" });
      state.uploads++;
      const blob = (init.body as FormData).get("file") as Blob;
      assert.ok(blob instanceof Blob);
      const id = `uploaded-${++serial}`;
      files.set(id, Buffer.from(await blob.arrayBuffer()));
      return Response.json(id);
    }
    const id = decodeURIComponent(url.pathname.slice("/file/".length));
    if (init?.method === "DELETE") {
      files.delete(id);
      return new Response(null, { status: 200 });
    }
    if (state.failDownload) return new Response(null, { status: 503, statusText: "Unavailable" });
    const file = files.get(id);
    return file ? new Response(new Uint8Array(file)) : new Response(null, { status: 404 });
  };
  const compiler = (toolchainKey = "linux-x64-gcc15", judgeUrl = "http://127.0.0.1:5050") =>
    createLocalJudgeProgramCompiler({
      judgeUrl,
      cacheDir,
      toolchainKey,
      fetch: request,
      testlibPath,
    });
  return { root, dataDir, cacheDir, sourcePath, testlibPath, compiler, state, files };
}

test("local program cache writes only inside cacheDir and never into problem dataDir", async (t) => {
  const f = await fixture(t);
  const compile = f.compiler();
  const first = await compile(f.dataDir, "judge.cpp", "checker");
  const second = await compile(f.dataDir, "judge.cpp", "checker");
  assert.equal(f.state.compiles, 1);
  assert.equal(f.state.uploads, 2);
  assert.notEqual(first, second);
  const dataDirEntries = await fs.readdir(f.root);
  assert.equal(dataDirEntries.includes(".judge-cache"), false);
  const cacheEntries = await fs.readdir(path.join(f.cacheDir, "programs"));
  assert.equal(cacheEntries.length, 1);
});

test("concurrent calls in the same node share one compilation and own distinct go-judge fileIds", async (t) => {
  const f = await fixture(t);
  const compile = f.compiler();
  const ids = await Promise.all(Array.from({ length: 8 }, () => compile(f.dataDir, "judge.cpp", "checker")));
  assert.equal(f.state.compiles, 1);
  assert.equal(new Set(ids).size, 8);
});

test("different toolchain keys or roles do not share compiled binaries", async (t) => {
  const f = await fixture(t);
  await f.compiler("linux-x64-gcc15")(f.dataDir, "judge.cpp", "checker");
  await f.compiler("linux-arm64-gcc15")(f.dataDir, "judge.cpp", "checker");
  await f.compiler("linux-x64-gcc15")(f.dataDir, "judge.cpp", "interactor");
  assert.equal(f.state.compiles, 3);
});

test("identical checker content under a new versioned data directory hits cache", async (t) => {
  const f = await fixture(t);
  const compile = f.compiler();
  await compile(f.dataDir, "judge.cpp", "checker");
  const v2Dir = path.join(f.root, "problem-data-v2");
  await fs.mkdir(v2Dir);
  await fs.writeFile(path.join(v2Dir, "judge.cpp"), "source-v1");
  await compile(v2Dir, "judge.cpp", "checker");
  assert.equal(f.state.compiles, 1);
});

test("corrupted local cache is automatically rebuilt", async (t) => {
  const f = await fixture(t);
  const compile = f.compiler();
  await compile(f.dataDir, "judge.cpp", "checker");
  const programsDir = path.join(f.cacheDir, "programs");
  const [cacheFile] = await fs.readdir(programsDir);
  await fs.writeFile(path.join(programsDir, cacheFile), "{corrupt");
  await compile(f.dataDir, "judge.cpp", "checker");
  assert.equal(f.state.compiles, 2);
});
