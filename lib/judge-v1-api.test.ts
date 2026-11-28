import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { NextResponse } from "next/server";
import ts from "typescript";
import { JudgeNodeStatus, Verdict } from "./generated/prisma/enums";
import * as protocol from "./judge-protocol";

function loadRoute<T>(filename: string, dependencies: Record<string, unknown>): T {
  const compiled = ts.transpileModule(readFileSync(path.resolve(filename), "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const exports = {};
  vm.runInNewContext(
    compiled.outputText,
    {
      exports,
      require: (name: string) => {
        assert.ok(name in dependencies, `Unexpected route dependency in ${filename}: ${name}`);
        return dependencies[name];
      },
      Response,
      Request,
      URL,
      console: { error() {}, warn() {}, log() {} },
    },
    { filename },
  );
  return exports as T;
}

test("claim route returns 204 immediately when node is DRAINING and returns manifest when ENABLED", async () => {
  const updatedSubmissions: unknown[] = [];
  let nodeStatus: JudgeNodeStatus = JudgeNodeStatus.DRAINING;
  let claimedCalls = 0;

  const route = loadRoute<{ POST: (req: Request) => Promise<Response> }>(
    "app/api/judge/v1/jobs/claim/route.ts",
    {
      "next/server": { NextResponse },
      "@/lib/generated/prisma/enums": { JudgeNodeStatus, Verdict },
      "@/lib/judge-auth": {
        authenticateJudgeNode: async () => ({
          ok: true,
          node: { id: "node-1", name: "cloud-1", status: nodeStatus, pools: ["default", "icpc"] },
        }),
      },
      "@/lib/judge-dispatcher": { waitForWakeup: async () => false },
      "@/lib/judge-protocol": protocol,
      "@/lib/problem-bundle-store": { syncProblemDataVersion: async () => "a".repeat(64) },
      "@/lib/queue": {
        judgeDispatcher: {
          claim: async () => {
            claimedCalls++;
            return {
              jobId: "judge-sub-s1",
              kind: "SUBMISSION",
              pool: "default",
              refId: "s1",
              payload: "",
              attempts: 1,
              leaseToken: "lease-123",
              leaseExpiresAt: Date.now() + 30_000,
            };
          },
          complete: async () => true,
          fail: async () => ({ status: "failed", kind: "SUBMISSION", refId: "s1", attempts: 1 }),
        },
      },
      "@/lib/prisma": {
        prisma: {
          submission: {
            findUnique: async () => ({
              id: "s1",
              language: "cpp",
              code: "int main(){}",
              problem: {
                id: 7,
                type: "default",
                defaultTimeLimit: 1000,
                defaultMemoryLimit: 256,
                judgeConfig: { cases: [{ input: "1.in", output: "1.out" }] },
                dataVersion: null,
              },
            }),
            update: async (arg: unknown) => {
              updatedSubmissions.push(arg);
            },
          },
        },
      },
    },
  );

  const drainRes = await route.POST(
    new Request("https://oj.test/api/judge/v1/jobs/claim", {
      method: "POST",
      body: JSON.stringify({ waitMs: 0 }),
    }),
  );
  assert.equal(drainRes.status, 204);
  assert.equal(claimedCalls, 0);

  nodeStatus = JudgeNodeStatus.ENABLED;
  const activeRes = await route.POST(
    new Request("https://oj.test/api/judge/v1/jobs/claim", {
      method: "POST",
      body: JSON.stringify({ waitMs: 0 }),
    }),
  );
  assert.equal(activeRes.status, 200);
  const manifest = await activeRes.json();
  assert.equal(manifest.kind, "SUBMISSION");
  assert.equal(manifest.leaseToken, "lease-123");
  assert.equal(manifest.problem.dataVersion, "a".repeat(64));
  assert.equal(updatedSubmissions.length, 1);
});

test("result route rejects stale leaseToken with 409 and prevents split-brain submission overwrite", async () => {
  let completeReturns = false;
  let updateManyCount = 1;
  const redisSets: string[] = [];

  const route = loadRoute<{
    POST: (req: Request, ctx: { params: Promise<{ jobId: string }> }) => Promise<Response>;
  }>("app/api/judge/v1/jobs/[jobId]/result/route.ts", {
    "next/server": { NextResponse },
    "@/lib/generated/prisma/enums": { Verdict },
    "@/lib/judge-auth": {
      authenticateJudgeNode: async () => ({ ok: true, node: { id: "node-1", name: "cloud-1" } }),
    },
    "@/lib/judge-dispatcher": {
      DEBUG_RESULT_CHANNEL_PREFIX: "judge:debug:result:",
      DEBUG_RESULT_KEY_PREFIX: "judge:debug:data:",
    },
    "@/lib/judge-protocol": protocol,
    "@/lib/queue": {
      judgeDispatcher: {
        getJobMeta: async () => ({ kind: "SUBMISSION", refId: "sub-99" }),
        complete: async () => completeReturns,
      },
    },
    "@/lib/prisma": {
      prisma: {
        submission: {
          updateMany: async () => ({ count: updateManyCount }),
        },
      },
    },
    "@/lib/redis": {
      redis: {
        set: async (key: string) => {
          redisSets.push(key);
          return "OK";
        },
        del: async () => 1,
        publish: async () => 1,
      },
    },
  });

  const payload = {
    kind: "SUBMISSION",
    leaseToken: "stale-lease",
    result: {
      verdict: "ACCEPTED",
      timeUsed: 25,
      memoryUsed: 4096,
      errorMessage: "",
      passedTests: 5,
      totalTests: 5,
    },
  };

  const staleRes = await route.POST(
    new Request("https://oj.test/api/judge/v1/jobs/judge-sub-sub-99/result", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
    { params: Promise.resolve({ jobId: "judge-sub-sub-99" }) },
  );
  assert.equal(staleRes.status, 409);
  assert.equal(redisSets.length, 0);

  completeReturns = true;
  updateManyCount = 1;
  const okRes = await route.POST(
    new Request("https://oj.test/api/judge/v1/jobs/judge-sub-sub-99/result", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
    { params: Promise.resolve({ jobId: "judge-sub-sub-99" }) },
  );
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { accepted: true });
  assert.deepEqual(redisSets, ["submission:sub-99:progress"]);
});
