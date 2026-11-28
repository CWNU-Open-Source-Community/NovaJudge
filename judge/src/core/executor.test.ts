import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { PolygonJudgeConfig } from "../protocol/index.js";
import { JudgeExecutor, type JudgeProgressEvent } from "./executor.js";
import type { SandboxRunResult } from "./sandbox-client.js";

const SECOND = 1_000_000_000;

const accepted = (overrides: Partial<SandboxRunResult> = {}): SandboxRunResult => ({
  status: "Accepted",
  time: 34_000_000,
  runTime: 1_300_000_000,
  memory: 32 * 1024 * 1024,
  exitStatus: 0,
  files: { stdout: "ok\n" },
  ...overrides,
});

const timeout = (time: number | undefined = 34_000_000) => accepted({
  status: "Time Limit Exceeded",
  time: time as number,
  runTime: 61 * SECOND,
  exitStatus: 9,
  files: { stdout: "incomplete", stderr: "untrusted diagnostic" },
});

async function createHarness(
  t: TestContext,
  options: {
    type: "default" | "spj" | "interactive" | "communication";
    responses: SandboxRunResult[][];
    language?: string;
    polygon?: PolygonJudgeConfig;
    sample?: { input: string; output: string };
    extraCases?: { inputName: string; outputName: string; input: string; output: string }[];
  },
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "novajudge-executor-test-"));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const dataDir = path.join(root, "data");
  const cacheDir = path.join(root, "cache");
  await fs.mkdir(dataDir);

  const sample = options.sample ?? { input: "input\n", output: "ok\n" };
  await fs.writeFile(path.join(dataDir, "input.in"), sample.input);
  await fs.writeFile(path.join(dataDir, "answer.out"), sample.output);
  await fs.writeFile(path.join(dataDir, "checker.cpp"), "// checker");
  await fs.writeFile(path.join(dataDir, "interactor.cpp"), "// interactor");
  await fs.writeFile(path.join(dataDir, "communicator.cpp"), "// communicator");

  const cases = [{ input: "input.in", output: "answer.out" }];
  for (const extra of options.extraCases ?? []) {
    await fs.writeFile(path.join(dataDir, extra.inputName), extra.input);
    await fs.writeFile(path.join(dataDir, extra.outputName), extra.output);
    cases.push({ input: extra.inputName, output: extra.outputName });
  }

  const requests: { cmd: { args: string[]; cpuLimit: number; clockLimit: number; files: ({ content?: string } | null)[]; copyIn?: Record<string, { content?: string; fileId?: string }> }[] }[] = [];
  const compiledPrograms: string[] = [];
  const progress: JudgeProgressEvent[] = [];
  const responses = [...options.responses];

  const executor = new JudgeExecutor({
    judgeUrl: "http://127.0.0.1:5050",
    cacheDir,
    watchdogMs: 60_000,
    compileJudgeProgram: async (_dir, name) => {
      compiledPrograms.push(name);
      return `judge-${name}`;
    },
    fetch: async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 200 });
      requests.push(JSON.parse(String(init?.body)));
      const next = responses.shift();
      assert.ok(next, "Unexpected extra sandbox invocation");
      return Response.json(next);
    },
  });

  const problem = {
    id: 42,
    type: options.type,
    defaultTimeLimit: 1000,
    defaultMemoryLimit: 128,
    judgeConfig: {
      cases,
      checker: "checker.cpp",
      interactor: "interactor.cpp",
      communicator: "communicator.cpp",
      ...(options.polygon ? { polygon: options.polygon } : {}),
    },
    samples: [{ ...sample }],
  };

  return {
    dataDir,
    requests,
    compiledPrograms,
    progress,
    runSubmission: async () => {
      const outcome = await executor.executeSubmission({
        submissionId: "sub-1",
        problem,
        language: options.language ?? "pypy3",
        code: "print('ok')",
        dataDir,
        onProgress: async (event) => { progress.push(event); },
      });
      assert.equal(responses.length, 0, "All expected sandbox responses must be consumed");
      return outcome;
    },
    runSampleDebug: async () => {
      const result = await executor.executeSampleDebug({
        problem,
        language: options.language ?? "pypy3",
        code: "print('ok')",
        dataDir,
      });
      assert.equal(responses.length, 0, "All expected sandbox responses must be consumed");
      return result;
    },
  };
}

test("standard submission normalizes CRLF inputs and reports progress", async (t) => {
  const h = await createHarness(t, {
    type: "default",
    responses: [[accepted()]],
    sample: { input: "1 2\r\n", output: "ok\n" },
  });
  const outcome = await h.runSubmission();
  assert.equal(outcome.verdict, "ACCEPTED");
  assert.equal(outcome.passedTests, 1);
  assert.equal(outcome.totalTests, 1);
  assert.equal(outcome.timeUsed, 34);
  assert.deepEqual(h.requests[0].cmd[0].files[0], { content: "1 2\n" });
  assert.equal(h.progress.at(-1)?.finished, true);
});

test("wall-only timeout is SYSTEM_ERROR while real CPU overrun is TLE", async (t) => {
  const wall = await createHarness(t, { type: "default", responses: [[timeout(34_000_000)]] });
  const wallOutcome = await wall.runSubmission();
  assert.equal(wallOutcome.verdict, "SYSTEM_ERROR");
  assert.match(wallOutcome.errorMessage, /CPU.*elapsed/);

  const cpu = await createHarness(t, { type: "default", responses: [[timeout(SECOND + 1)]] });
  const cpuOutcome = await cpu.runSubmission();
  assert.equal(cpuOutcome.verdict, "TIME_LIMIT_EXCEEDED");
});

test("fails fast on first WA without running subsequent test cases", async (t) => {
  const h = await createHarness(t, {
    type: "default",
    responses: [[accepted({ files: { stdout: "wrong\n" } })]],
    extraCases: [{ inputName: "2.in", outputName: "2.out", input: "second\n", output: "ok\n" }],
  });
  const outcome = await h.runSubmission();
  assert.equal(outcome.verdict, "WRONG_ANSWER");
  assert.equal(outcome.passedTests, 0);
  assert.equal(outcome.totalTests, 2);
  assert.equal(h.requests.length, 1);
});

test("Polygon two-run communication with interactive first run compiles both judges", async (t) => {
  const bridge = accepted({ files: { "tout.txt": "next\r\n" } });
  const h = await createHarness(t, {
    type: "communication",
    polygon: { run_count: 2, interactor_runs: [1] },
    responses: [[accepted(), bridge], [accepted()], [accepted()]],
    sample: { input: "private\r\n", output: "ok\n" },
  });
  const outcome = await h.runSubmission();
  assert.equal(outcome.verdict, "ACCEPTED");
  assert.deepEqual(h.compiledPrograms, ["checker.cpp", "interactor.cpp"]);
  assert.deepEqual(h.requests[0].cmd[1].copyIn?.["input.in"], { content: "private\n" });
  assert.deepEqual(h.requests[1].cmd[0].files[0], { content: "next\r\n" });
  assert.deepEqual(h.requests[2].cmd[0].copyIn?.["input.in"], { content: "private\n" });
});

test("sample debugging works for standard and SPJ problems", async (t) => {
  const spj = await createHarness(t, {
    type: "spj",
    responses: [[accepted()], [accepted()]],
  });
  const res = await spj.runSampleDebug();
  assert.equal(res.compile.ok, true);
  assert.equal(res.summary.passed, 1);
  assert.equal(res.results[0].verdict, "AC");
});
