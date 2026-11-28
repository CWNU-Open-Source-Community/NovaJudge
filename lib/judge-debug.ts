import { randomUUID } from "node:crypto";
import { redis } from "./redis";
import { judgeDispatcher } from "./queue";
import { debugJobId, waitForDebugResult } from "./judge-dispatcher";
import { listJudgeWorkers } from "./worker-registry";
import { syncProblemDataVersion } from "./problem-bundle-store";
import {
  DEFAULT_JUDGE_POOL,
  getPolygonJudgeConfig,
  type DebugAllSamplesResult,
  type JudgeConfigPayload,
  type JudgeSampleInput,
} from "./judge-protocol";

export interface RemoteDebugProblem {
  id: number;
  type: string;
  defaultTimeLimit: number;
  defaultMemoryLimit: number;
  judgeConfig: unknown;
  samples: JudgeSampleInput[];
  dataVersion?: string | null;
}

export interface SampleDebugQueuedPayload {
  debugId: string;
  problem: {
    id: number;
    type: string;
    defaultTimeLimit: number;
    defaultMemoryLimit: number;
    judgeConfig: JudgeConfigPayload | null;
    samples: JudgeSampleInput[];
    dataVersion: string | null;
  };
  language: string;
  code: string;
}

const DEFAULT_DEBUG_TIMEOUT_MS = 45_000;

/**
 * Dispatches sample debugging as a high-priority remote judge job so the Web server
 * never needs direct access to go-judge or local test data execution.
 */
export async function runRemoteSampleDebug(
  problem: RemoteDebugProblem,
  code: string,
  language: string,
  timeoutMs = DEFAULT_DEBUG_TIMEOUT_MS,
): Promise<DebugAllSamplesResult> {
  const workers = await listJudgeWorkers();
  const availableWorkers = workers.filter((w) => w.status !== "DRAINING" && w.status !== "DISABLED");
  if (availableWorkers.length === 0) {
    return {
      compile: {
        ok: false,
        message: "No active judge nodes are online. Start a judge node and retry.",
      },
      results: [],
      summary: { total: problem.samples.length, passed: 0 },
    };
  }

  const judgeConfig = (problem.judgeConfig ?? null) as JudgeConfigPayload | null;
  const polygon = getPolygonJudgeConfig(judgeConfig?.polygon);
  const needsDataBundle =
    problem.type === "spj" ||
    problem.type === "communication" ||
    problem.type === "interactive" ||
    !!polygon;

  let dataVersion = problem.dataVersion ?? null;
  if (needsDataBundle && !dataVersion) {
    dataVersion = await syncProblemDataVersion(problem.id);
  }

  const debugId = randomUUID();
  const payload: SampleDebugQueuedPayload = {
    debugId,
    problem: {
      id: problem.id,
      type: problem.type,
      defaultTimeLimit: problem.defaultTimeLimit,
      defaultMemoryLimit: problem.defaultMemoryLimit,
      judgeConfig,
      samples: problem.samples,
      dataVersion,
    },
    language,
    code,
  };

  await judgeDispatcher.enqueue({
    jobId: debugJobId(debugId),
    kind: "SAMPLE_DEBUG",
    refId: debugId,
    pool: DEFAULT_JUDGE_POOL,
    priority: "debug",
    payload: JSON.stringify(payload),
    maxAttempts: 1,
  });

  const raw = await waitForDebugResult(debugId, redis, timeoutMs);
  if (!raw) {
    return {
      compile: {
        ok: false,
        message: "Sample debugging timed out waiting for an available judge node.",
      },
      results: [],
      summary: { total: problem.samples.length, passed: 0 },
    };
  }

  return JSON.parse(raw) as DebugAllSamplesResult;
}
