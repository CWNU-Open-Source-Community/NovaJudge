import { redis } from "./redis";
import { judgeQueue } from "./queue";
import { prisma } from "./prisma";
import type { ActiveJobSummary, JudgeNodeStatus, ToolchainInfo } from "./judge-protocol";

export const JUDGE_WORKER_KEY_PREFIX = "judge:worker:heartbeat:";
export const JUDGE_WORKER_SEQUENCE_KEY = "judge:worker:seq";

// 心跳过期时间（秒）。评测机每 5 秒心跳一次，超过 20 秒无心跳视为离线。
export const JUDGE_WORKER_HEARTBEAT_TTL = 20;

// 控制面调度器（比赛状态流转 + 租约回收）的分布式租约 key。
export const SCHEDULER_LEASE_KEY = "judge:scheduler:leader";

export interface JudgeWorkerInfo {
  /** 节点 ID（JudgeNode.id） */
  id: string;
  /** 后台显示名称 */
  name?: string;
  /** 节点控制状态 */
  status?: JudgeNodeStatus;
  /** 所属评测池 */
  pools?: string[];
  pid: number;
  hostname: string;
  platform: string;
  arch?: string;
  cpuCount?: number;
  lastIp?: string;
  concurrency: number;
  startedAt: number;
  lastHeartbeat: number;
  processed: number;
  activeJobs: { jobId: string; submissionId: string; kind?: string; problemId?: number }[];
  judgeApi: string;
  goJudgeOnline?: boolean;
  goJudgeVersion?: string;
  toolchainHash?: string;
  toolchainInfo?: ToolchainInfo;
  cacheBytes?: number;
}

export interface RegisteredJudgeNodeView {
  id: string;
  name: string;
  tokenPrefix: string;
  status: JudgeNodeStatus;
  pools: string[];
  online: boolean;
  hostname: string | null;
  platform: string | null;
  arch: string | null;
  cpuCount: number | null;
  concurrency: number | null;
  lastIp: string | null;
  goJudgeOnline: boolean;
  goJudgeVersion: string | null;
  toolchainHash: string | null;
  toolchainInfo: ToolchainInfo | null;
  lastHeartbeat: number | null;
  startedAt: number | null;
  processed: number;
  activeJobs: { jobId: string; submissionId: string; kind?: string; problemId?: number }[];
  cacheBytes: number | null;
  createdAt: string;
}

export interface JudgeClusterOverview {
  workers: JudgeWorkerInfo[];
  nodes: RegisteredJudgeNodeView[];
  queue: Record<string, number> | null;
  toolchainMismatch: boolean;
  distinctToolchains: string[];
}

function keyOf(id: string) {
  return `${JUDGE_WORKER_KEY_PREFIX}${id}`;
}

const REGISTRY_READ_TIMEOUT_MS = 2_000;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isJudgeWorkerInfo(value: unknown): value is JudgeWorkerInfo {
  if (!value || typeof value !== "object") return false;

  const info = value as Partial<JudgeWorkerInfo>;
  return (
    typeof info.id === "string" &&
    info.id.length > 0 &&
    isFiniteNumber(info.pid) &&
    typeof info.hostname === "string" &&
    typeof info.platform === "string" &&
    isFiniteNumber(info.concurrency) &&
    info.concurrency > 0 &&
    isFiniteNumber(info.startedAt) &&
    isFiniteNumber(info.lastHeartbeat) &&
    isFiniteNumber(info.processed) &&
    Array.isArray(info.activeJobs) &&
    info.activeJobs.every(
      (job) =>
        !!job &&
        typeof job === "object" &&
        typeof job.jobId === "string" &&
        typeof job.submissionId === "string",
    ) &&
    typeof info.judgeApi === "string"
  );
}

async function withRegistryReadTimeout<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Judge worker registry read timed out")),
      REGISTRY_READ_TIMEOUT_MS,
    );
  });

  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function toWorkerActiveJobs(activeJobs: ActiveJobSummary[]) {
  return activeJobs.map((job) => ({
    jobId: job.jobId,
    submissionId: job.submissionId || job.jobId,
    kind: job.kind,
    problemId: job.problemId,
  }));
}

/** 注册 / 刷新一台评测机的实时心跳信息 */
export async function registerJudgeWorker(info: JudgeWorkerInfo) {
  await redis.set(
    keyOf(info.id),
    JSON.stringify(info),
    "EX",
    JUDGE_WORKER_HEARTBEAT_TTL,
  );
}

/** 评测机关闭或被禁用时清理心跳 */
export async function unregisterJudgeWorker(id: string) {
  await redis.del(keyOf(id));
}

/** 列出当前所有在线的评测机 */
export async function listJudgeWorkers(): Promise<JudgeWorkerInfo[]> {
  try {
    if (redis.status !== "ready") return [];

    const keys: string[] = [];
    let cursor = "0";
    do {
      const [next, batch] = (await withRegistryReadTimeout(
        redis.scan(
          cursor,
          "MATCH",
          `${JUDGE_WORKER_KEY_PREFIX}*`,
          "COUNT",
          200,
        ),
      )) as [string, string[]];
      cursor = next;
      keys.push(...batch);
    } while (cursor !== "0");

    if (keys.length === 0) return [];

    const values = await withRegistryReadTimeout(redis.mget(...keys));
    const now = Date.now();
    const workers: JudgeWorkerInfo[] = [];

    for (let i = 0; i < keys.length; i++) {
      const raw = values[i];
      if (!raw) continue;
      try {
        const info: unknown = JSON.parse(raw);
        if (!isJudgeWorkerInfo(info)) continue;

        const idFromKey = keys[i].slice(JUDGE_WORKER_KEY_PREFIX.length);
        if (info.id !== idFromKey) continue;

        if (now - info.lastHeartbeat > JUDGE_WORKER_HEARTBEAT_TTL * 1000) {
          continue;
        }
        workers.push(info);
      } catch {
        // Ignore malformed entries.
      }
    }

    workers.sort((a, b) =>
      (a.name || a.id).localeCompare(b.name || b.id, undefined, { numeric: true }),
    );
    return workers;
  } catch {
    return [];
  }
}

/** 融合数据库注册节点与 Redis 实时心跳，生成完整评测集群视图 */
export async function getJudgeClusterOverview(): Promise<JudgeClusterOverview> {
  const [workers, queue, dbNodes] = await Promise.all([
    listJudgeWorkers(),
    getJudgeQueueStats(),
    prisma.judgeNode
      .findMany({ orderBy: [{ createdAt: "asc" }] })
      .catch(() => []),
  ]);

  const liveById = new Map(workers.map((w) => [w.id, w]));
  const nodes: RegisteredJudgeNodeView[] = dbNodes.map((node) => {
    const live = liveById.get(node.id);
    const online = !!live && node.status !== "DISABLED";
    return {
      id: node.id,
      name: node.name,
      tokenPrefix: node.tokenPrefix,
      status: node.status,
      pools: node.pools,
      online,
      hostname: live?.hostname ?? node.hostname,
      platform: live?.platform ?? node.platform,
      arch: live?.arch ?? node.arch,
      cpuCount: live?.cpuCount ?? node.cpuCount,
      concurrency: live?.concurrency ?? node.concurrency,
      lastIp: live?.lastIp ?? node.lastIp,
      goJudgeOnline: live?.goJudgeOnline ?? false,
      goJudgeVersion: live?.goJudgeVersion ?? node.goJudgeVersion,
      toolchainHash: live?.toolchainHash ?? node.toolchainHash,
      toolchainInfo: (live?.toolchainInfo ?? node.toolchainInfo ?? null) as ToolchainInfo | null,
      lastHeartbeat: live?.lastHeartbeat ?? (node.lastHeartbeatAt ? node.lastHeartbeatAt.getTime() : null),
      startedAt: live?.startedAt ?? null,
      processed: live?.processed ?? 0,
      activeJobs: live?.activeJobs ?? [],
      cacheBytes: live?.cacheBytes ?? null,
      createdAt: node.createdAt.toISOString(),
    };
  });

  // Sort online nodes first, then alphabetically by name.
  nodes.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  });

  const onlineToolchains = [
    ...new Set(
      nodes
        .filter((n) => n.online && n.toolchainHash)
        .map((n) => n.toolchainHash as string),
    ),
  ];

  return {
    workers,
    nodes,
    queue,
    toolchainMismatch: onlineToolchains.length > 1,
    distinctToolchains: onlineToolchains,
  };
}

/** 获取判题队列的统计信息 */
export async function getJudgeQueueStats(): Promise<Record<string, number> | null> {
  try {
    if (redis.status !== "ready") return null;

    const counts = await withRegistryReadTimeout(judgeQueue.getJobCounts());
    return counts as Record<string, number>;
  } catch {
    return null;
  }
}

/**
 * 尝试获取控制面调度器的租约（5 秒）。
 * 多 Web 实例下只有拿到租约的实例执行比赛状态推进与过期租约回收。
 */
export async function tryAcquireSchedulerLease(ownerId: string) {
  const ok = await redis.set(SCHEDULER_LEASE_KEY, ownerId, "EX", 5, "NX");
  return ok === "OK";
}
