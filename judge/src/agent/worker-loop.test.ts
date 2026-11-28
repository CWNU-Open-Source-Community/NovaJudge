import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import JSZip from "jszip";
import { JudgeExecutor } from "../core/executor.js";
import type { JudgeJobManifest, JudgeResultRequest } from "../protocol/index.js";
import { JudgeAgent } from "./worker-loop.js";

test("JudgeAgent auto-registers via Join Token, caches bundle, executes submission, and reports result", async (t: TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "novajudge-agent-e2e-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const zip = new JSZip();
  zip.file("1.in", "2 3\n");
  zip.file("1.out", "5\n");
  const zipBuf = await zip.generateAsync({ type: "nodebuffer" });
  const zipSha = createHash("sha256").update(zipBuf).digest("hex");
  const dataVersion = "d".repeat(64);

  let registered = false;
  let heartbeats = 0;
  let jobIssued = false;
  const progressEvents: unknown[] = [];
  let reportedResult: JudgeResultRequest | null = null;
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((r) => { resolveDone = r; });

  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;

    if (url.pathname === "/api/judge/v1/register") {
      assert.equal(auth, "Bearer njjoin_testsecret");
      registered = true;
      return Response.json(
        {
          nodeId: "node-lab-1",
          name: "lab-01",
          token: "njj_issuedtoken1234567890",
          pools: ["default"],
          status: "ENABLED",
        },
        { status: 201 },
      );
    }

    if (url.pathname === "/api/judge/v1/heartbeat") {
      assert.equal(auth, "Bearer njj_issuedtoken1234567890");
      heartbeats++;
      return Response.json({
        nodeId: "node-lab-1",
        name: "lab-01",
        status: "ENABLED",
        pools: ["default"],
        serverTime: Date.now(),
      });
    }

    if (url.pathname === "/api/judge/v1/jobs/claim") {
      assert.equal(auth, "Bearer njj_issuedtoken1234567890");
      if (!jobIssued) {
        jobIssued = true;
        const manifest: JudgeJobManifest = {
          kind: "SUBMISSION",
          jobId: "judge-sub-42",
          leaseToken: "lease-xyz",
          leaseMs: 30_000,
          submissionId: "42",
          language: "pypy3",
          code: "print(5)",
          problem: {
            id: 1,
            type: "default",
            defaultTimeLimit: 1000,
            defaultMemoryLimit: 128,
            judgeConfig: { cases: [{ input: "1.in", output: "1.out" }] },
            dataVersion,
          },
        };
        return Response.json(manifest);
      }
      await new Promise((r) => setTimeout(r, 50));
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/api/judge/v1/problems/1/bundle") {
      assert.equal(auth, "Bearer njj_issuedtoken1234567890");
      assert.equal(url.searchParams.get("version"), dataVersion);
      return new Response(new Uint8Array(zipBuf), {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "X-Content-SHA256": zipSha,
        },
      });
    }

    if (url.pathname === "/api/judge/v1/jobs/judge-sub-42/progress") {
      progressEvents.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, leaseExpiresAt: Date.now() + 30_000 });
    }

    if (url.pathname === "/api/judge/v1/jobs/judge-sub-42/result") {
      reportedResult = JSON.parse(String(init?.body)) as JudgeResultRequest;
      resolveDone();
      return Response.json({ accepted: true });
    }

    throw new Error(`Unexpected fetch URL: ${url.toString()}`);
  };

  const mockSandboxFetch: typeof fetch = async (_url, init) => {
    if (init?.method === "DELETE") return new Response(null, { status: 200 });
    return Response.json([
      {
        status: "Accepted",
        exitStatus: 0,
        time: 12_000_000,
        runTime: 50_000_000,
        memory: 8 * 1024 * 1024,
        files: { stdout: "5\n" },
      },
    ]);
  };

  const cacheDir = path.join(root, "cache");
  const credentialsFile = path.join(cacheDir, "credentials.json");
  const executor = new JudgeExecutor({
    judgeUrl: "http://127.0.0.1:5050",
    cacheDir,
    fetch: mockSandboxFetch,
  });

  const agent = new JudgeAgent(
    {
      controlPlaneUrl: "https://oj.example.test",
      joinToken: "njjoin_testsecret",
      nodeName: "lab-01",
      concurrency: 1,
      pools: ["default"],
      goJudgeApi: "http://127.0.0.1:5050",
      cacheDir,
      credentialsFile,
      cacheMaxBytes: 100 * 1024 * 1024,
      heartbeatIntervalMs: 60_000,
      claimWaitMs: 500,
    },
    {
      fetch: mockFetch,
      executor,
      probeToolchain: async () => ({
        info: {
          goJudgeOnline: true,
          goJudgeVersion: "1.12.3",
          gccVersion: "gcc 15.2.0",
          arch: "x64",
          platform: "linux",
        },
        hash: "e".repeat(64),
      }),
    },
  );

  await agent.start();
  await donePromise;
  await agent.stop(5_000);

  assert.equal(registered, true);
  assert.ok(heartbeats >= 1);
  assert.ok(progressEvents.length >= 1);
  const finalResult = reportedResult as JudgeResultRequest | null;
  assert.ok(finalResult);
  assert.equal(finalResult.kind, "SUBMISSION");
  assert.equal(finalResult.result.verdict, "ACCEPTED");
  assert.equal(finalResult.result.passedTests, 1);

  const savedCreds = JSON.parse(await fs.readFile(credentialsFile, "utf8"));
  assert.equal(savedCreds.token, "njj_issuedtoken1234567890");
});
