import Redis from "ioredis";
import {
  closeWakeupSubscriber,
  createJudgeDispatcher,
  submissionJobId,
  type EnqueueOutcome,
  type JudgePriority,
} from "./judge-dispatcher";

export { JUDGE_QUEUE_NAME } from "./queue-constants";

const globalForJudgeQueue = globalThis as unknown as {
  judgeQueueConnection?: Redis;
};

// HTTP / Server Action 侧必须快速失败，不能复用无限重试连接。
// 否则 Redis 下线时一次提交或批量重判会无限等待，也就无法执行数据库回滚。
export const judgeQueueConnection =
  globalForJudgeQueue.judgeQueueConnection ||
  new Redis(process.env.REDIS_URL || "redis://localhost:6379", {
    maxRetriesPerRequest: 1,
    connectTimeout: 5000,
    commandTimeout: 5000,
  });

if (process.env.NODE_ENV !== "production") {
  globalForJudgeQueue.judgeQueueConnection = judgeQueueConnection;
}

export const judgeDispatcher = createJudgeDispatcher(judgeQueueConnection);

export interface JudgeQueueJobHandle {
  id: string;
  getState: () => Promise<string>;
  remove: () => Promise<void>;
}

/**
 * Compatibility facade preserving the minimal Queue surface used by
 * rejudge and monitoring callers while routing through the Scheme B Redis dispatcher.
 */
export const judgeQueue = {
  async getJob(jobId: string): Promise<JudgeQueueJobHandle | undefined> {
    const state = await judgeDispatcher.getJobState(jobId);
    if (state === "unknown") return undefined;
    return {
      id: jobId,
      getState: () => judgeDispatcher.getJobState(jobId),
      remove: () => judgeDispatcher.removeJob(jobId),
    };
  },

  async getJobCounts(): Promise<Record<string, number>> {
    return judgeDispatcher.getStats();
  },

  async add(_name: string, data: { submissionId: string }) {
    return enqueueJudge(data.submissionId);
  },

  async close(): Promise<void> {
    await closeWakeupSubscriber();
  },
};

export async function closeJudgeQueue(): Promise<void> {
  let queueError: unknown;
  try {
    await judgeQueue.close();
  } catch (error) {
    queueError = error;
  }

  if (judgeQueueConnection.status !== "end") {
    try {
      await judgeQueueConnection.quit();
    } catch {
      judgeQueueConnection.disconnect();
    }
  }

  if (queueError) throw queueError;
}

export type EnqueueJudgeOutcome = EnqueueOutcome;

export interface EnqueueJudgeResult {
  outcome: EnqueueJudgeOutcome;
}

export interface EnqueueJudgeOptions {
  pool?: string | null;
  priority?: Exclude<JudgePriority, "debug">;
}

/**
 * 幂等地将一次提交放入控制面判题队列。
 * 支持按比赛路由至指定评测池（默认 "default"）以及重判低优先级，避免大批量重判阻塞实时提交。
 */
export async function enqueueJudge(
  submissionId: string,
  options: EnqueueJudgeOptions = {},
): Promise<EnqueueJudgeResult> {
  let pool = options.pool;
  if (pool === undefined) {
    // Optional pool lookup for contest-scoped submissions; fallback to default pool.
    try {
      const { prisma } = await import("./prisma");
      const sub = await prisma.submission.findUnique({
        where: { id: submissionId },
        select: { contest: { select: { judgePool: true } } },
      });
      pool = sub?.contest?.judgePool ?? null;
    } catch {
      pool = null;
    }
  }

  const outcome = await judgeDispatcher.enqueue({
    jobId: submissionJobId(submissionId),
    kind: "SUBMISSION",
    refId: submissionId,
    pool,
    priority: options.priority ?? "submission",
    maxAttempts: 3,
  });
  return { outcome };
}
