import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import Redis from "ioredis";
import {
  DEFAULT_JUDGE_POOL,
  DEFAULT_LEASE_MS,
  normalizePoolNames,
  type JudgeJobKind,
} from "./judge-protocol";

export type JudgePriority = "debug" | "submission" | "rejudge";

const PRIORITY_RANK: Record<JudgePriority, number> = {
  debug: 0,
  submission: 10,
  rejudge: 20,
};

export const DISPATCHER_PREFIX = "judge:q";
export const WAKEUP_CHANNEL = `${DISPATCHER_PREFIX}:wakeup`;
export const DEBUG_RESULT_CHANNEL_PREFIX = "judge:debug:result:";
export const DEBUG_RESULT_KEY_PREFIX = "judge:debug:data:";

const KEY_POOLS = `${DISPATCHER_PREFIX}:pools`;
const KEY_ACTIVE = `${DISPATCHER_PREFIX}:active`;
const KEY_STATS = `${DISPATCHER_PREFIX}:stats`;

export function waitingKeyOf(pool: string) {
  return `${DISPATCHER_PREFIX}:waiting:${pool}`;
}

export function jobKeyOf(jobId: string) {
  return `${DISPATCHER_PREFIX}:job:${jobId}`;
}

export function submissionJobId(submissionId: string) {
  return `judge-sub-${submissionId}`;
}

export function debugJobId(debugId: string) {
  return `judge-dbg-${debugId}`;
}

export function computeQueueScore(priority: JudgePriority, nowMs: number): number {
  // Priority rank occupies high digits; millisecond timestamp provides FIFO tie-breaking.
  return PRIORITY_RANK[priority] * 1_000_000_000_000 + (nowMs % 1_000_000_000_000);
}

// Atomic Lua scripts executed on the control-plane Redis instance.
const ENQUEUE_SCRIPT = `
local jobKey = KEYS[1]
local waitingKey = KEYS[2]
local poolsKey = KEYS[3]
local activeKey = KEYS[4]

local jobId = ARGV[1]
local kind = ARGV[2]
local pool = ARGV[3]
local refId = ARGV[4]
local score = tonumber(ARGV[5])
local maxAttempts = ARGV[6]
local payload = ARGV[7]
local nowMs = ARGV[8]

local currentState = redis.call('HGET', jobKey, 'state')
if currentState == 'active' then
  return 'already-active'
end
if currentState == 'waiting' then
  return 'already-queued'
end

-- Remove any stale references from previous completed/failed runs (e.g. rejudge).
redis.call('ZREM', activeKey, jobId)
redis.call('ZREM', waitingKey, jobId)
redis.call('PERSIST', jobKey)
redis.call('HSET', jobKey,
  'jobId', jobId,
  'kind', kind,
  'pool', pool,
  'refId', refId,
  'state', 'waiting',
  'score', tostring(score),
  'attempts', '0',
  'maxAttempts', maxAttempts,
  'payload', payload,
  'enqueuedAt', nowMs,
  'ownerNodeId', '',
  'leaseToken', '',
  'leaseExpiresAt', '0'
)
redis.call('SADD', poolsKey, pool)
redis.call('ZADD', waitingKey, score, jobId)
return 'enqueued'
`;

const CLAIM_SCRIPT = `
local activeKey = KEYS[1]
local nodeId = ARGV[1]
local leaseToken = ARGV[2]
local nowMs = tonumber(ARGV[3])
local leaseMs = tonumber(ARGV[4])
local poolCount = tonumber(ARGV[5])

local bestPool = nil
local bestJobId = nil
local bestScore = nil

for i = 1, poolCount do
  local pool = ARGV[5 + i]
  local wKey = '${DISPATCHER_PREFIX}:waiting:' .. pool
  local top = redis.call('ZRANGE', wKey, 0, 0, 'WITHSCORES')
  if top and #top >= 2 then
    local candidateId = top[1]
    local candidateScore = tonumber(top[2])
    if bestScore == nil or candidateScore < bestScore then
      bestScore = candidateScore
      bestJobId = candidateId
      bestPool = pool
    end
  end
end

if bestJobId == nil then
  return nil
end

local waitingKey = '${DISPATCHER_PREFIX}:waiting:' .. bestPool
redis.call('ZREM', waitingKey, bestJobId)

local jobKey = '${DISPATCHER_PREFIX}:job:' .. bestJobId
local kind = redis.call('HGET', jobKey, 'kind')
if not kind then
  return nil
end

local refId = redis.call('HGET', jobKey, 'refId') or ''
local payload = redis.call('HGET', jobKey, 'payload') or ''
local attempts = redis.call('HINCRBY', jobKey, 'attempts', 1)
local expiresAt = nowMs + leaseMs

redis.call('HSET', jobKey,
  'state', 'active',
  'ownerNodeId', nodeId,
  'leaseToken', leaseToken,
  'claimedAt', tostring(nowMs),
  'leaseExpiresAt', tostring(expiresAt)
)
redis.call('ZADD', activeKey, expiresAt, bestJobId)

return { bestJobId, kind, bestPool, refId, payload, tostring(attempts), tostring(expiresAt) }
`;

const RENEW_SCRIPT = `
local jobKey = KEYS[1]
local activeKey = KEYS[2]
local jobId = ARGV[1]
local leaseToken = ARGV[2]
local expiresAt = tonumber(ARGV[3])

local state = redis.call('HGET', jobKey, 'state')
local currentToken = redis.call('HGET', jobKey, 'leaseToken')
if state ~= 'active' or currentToken ~= leaseToken then
  return 0
end

redis.call('HSET', jobKey, 'leaseExpiresAt', tostring(expiresAt))
redis.call('ZADD', activeKey, expiresAt, jobId)
return expiresAt
`;

const COMPLETE_SCRIPT = `
local jobKey = KEYS[1]
local activeKey = KEYS[2]
local statsKey = KEYS[3]
local jobId = ARGV[1]
local leaseToken = ARGV[2]
local nowMs = ARGV[3]
local ttlSec = tonumber(ARGV[4])

local state = redis.call('HGET', jobKey, 'state')
local currentToken = redis.call('HGET', jobKey, 'leaseToken')
if state ~= 'active' or currentToken ~= leaseToken then
  return 0
end

redis.call('ZREM', activeKey, jobId)
redis.call('HSET', jobKey, 'state', 'completed', 'finishedAt', nowMs, 'leaseToken', '')
redis.call('EXPIRE', jobKey, ttlSec)
redis.call('HINCRBY', statsKey, 'completed', 1)
return 1
`;

const FAIL_SCRIPT = `
local jobKey = KEYS[1]
local activeKey = KEYS[2]
local statsKey = KEYS[3]
local jobId = ARGV[1]
local leaseToken = ARGV[2]
local retryable = tonumber(ARGV[3])
local nowMs = ARGV[4]
local ttlSec = tonumber(ARGV[5])

local state = redis.call('HGET', jobKey, 'state')
local currentToken = redis.call('HGET', jobKey, 'leaseToken')
if state ~= 'active' or currentToken ~= leaseToken then
  return { 'conflict', '', '', '0' }
end

redis.call('ZREM', activeKey, jobId)
local kind = redis.call('HGET', jobKey, 'kind') or ''
local pool = redis.call('HGET', jobKey, 'pool') or '${DEFAULT_JUDGE_POOL}'
local refId = redis.call('HGET', jobKey, 'refId') or ''
local attempts = tonumber(redis.call('HGET', jobKey, 'attempts') or '1')
local maxAttempts = tonumber(redis.call('HGET', jobKey, 'maxAttempts') or '3')
local score = tonumber(redis.call('HGET', jobKey, 'score') or nowMs)

if retryable == 1 and attempts < maxAttempts then
  redis.call('HSET', jobKey, 'state', 'waiting', 'ownerNodeId', '', 'leaseToken', '', 'leaseExpiresAt', '0')
  redis.call('ZADD', '${DISPATCHER_PREFIX}:waiting:' .. pool, score, jobId)
  return { 'requeued', kind, refId, tostring(attempts), pool }
end

redis.call('HSET', jobKey, 'state', 'failed', 'finishedAt', nowMs, 'leaseToken', '')
redis.call('EXPIRE', jobKey, ttlSec)
redis.call('HINCRBY', statsKey, 'failed', 1)
return { 'failed', kind, refId, tostring(attempts), pool }
`;

const REAP_EXPIRED_SCRIPT = `
local activeKey = KEYS[1]
local statsKey = KEYS[2]
local nowMs = tonumber(ARGV[1])
local batchSize = tonumber(ARGV[2])
local failTtlSec = tonumber(ARGV[3])

local expired = redis.call('ZRANGEBYSCORE', activeKey, '-inf', nowMs, 'LIMIT', 0, batchSize)
local results = {}

for _, jobId in ipairs(expired) do
  redis.call('ZREM', activeKey, jobId)
  local jobKey = '${DISPATCHER_PREFIX}:job:' .. jobId
  local state = redis.call('HGET', jobKey, 'state')
  if state == 'active' then
    local kind = redis.call('HGET', jobKey, 'kind') or ''
    local pool = redis.call('HGET', jobKey, 'pool') or '${DEFAULT_JUDGE_POOL}'
    local refId = redis.call('HGET', jobKey, 'refId') or ''
    local expiredLeaseToken = redis.call('HGET', jobKey, 'leaseToken') or ''
    local attempts = tonumber(redis.call('HGET', jobKey, 'attempts') or '1')
    local maxAttempts = tonumber(redis.call('HGET', jobKey, 'maxAttempts') or '3')
    local score = tonumber(redis.call('HGET', jobKey, 'score') or tostring(nowMs))

    if attempts < maxAttempts then
      redis.call('HSET', jobKey, 'state', 'waiting', 'ownerNodeId', '', 'leaseToken', '', 'leaseExpiresAt', '0')
      redis.call('ZADD', '${DISPATCHER_PREFIX}:waiting:' .. pool, score, jobId)
      table.insert(results, { jobId, 'requeued', kind, refId, tostring(attempts), pool, expiredLeaseToken })
    else
      redis.call('HSET', jobKey, 'state', 'failed', 'finishedAt', tostring(nowMs), 'leaseToken', '')
      redis.call('EXPIRE', jobKey, failTtlSec)
      redis.call('HINCRBY', statsKey, 'failed', 1)
      table.insert(results, { jobId, 'failed', kind, refId, tostring(attempts), pool, expiredLeaseToken })
    end
  end
end

return results
`;

export interface ClaimedJobRecord {
  jobId: string;
  kind: JudgeJobKind;
  pool: string;
  refId: string;
  payload: string;
  attempts: number;
  leaseToken: string;
  leaseExpiresAt: number;
}

export interface ReapedJobEvent {
  jobId: string;
  action: "requeued" | "failed";
  kind: JudgeJobKind;
  refId: string;
  attempts: number;
  pool: string;
  expiredLeaseToken: string;
}

export type EnqueueOutcome = "enqueued" | "already-queued" | "already-active";

export interface DispatcherRedis {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  publish(channel: string, message: string): Promise<number>;
  hget(key: string, field: string): Promise<string | null>;
  hgetall(key: string): Promise<Record<string, string>>;
  smembers(key: string): Promise<string[]>;
  zcard(key: string): Promise<number>;
  del(...keys: string[]): Promise<number>;
  zrem(key: string, ...members: string[]): Promise<number>;
}

// Single shared wakeup emitter per Web process, backed by one Redis Pub/Sub subscriber.
const globalWakeup = globalThis as unknown as {
  judgeWakeupEmitter?: EventEmitter;
  judgeWakeupSubscriber?: Redis;
  judgeWakeupSubscribed?: boolean;
};

function getWakeupEmitter(): EventEmitter {
  if (!globalWakeup.judgeWakeupEmitter) {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(0);
    globalWakeup.judgeWakeupEmitter = emitter;
  }
  return globalWakeup.judgeWakeupEmitter;
}

function ensureWakeupSubscriber() {
  if (globalWakeup.judgeWakeupSubscribed) return;
  globalWakeup.judgeWakeupSubscribed = true;
  const sub = new Redis(process.env.REDIS_URL || "redis://localhost:6379", {
    maxRetriesPerRequest: null,
    lazyConnect: false,
  });
  sub.on("message", (channel, message) => {
    if (channel === WAKEUP_CHANNEL) {
      getWakeupEmitter().emit("wakeup", message || DEFAULT_JUDGE_POOL);
    } else if (channel.startsWith(DEBUG_RESULT_CHANNEL_PREFIX)) {
      getWakeupEmitter().emit(channel, message);
    }
  });
  sub.on("error", () => {
    // Reconnects automatically; long-poll has a short fallback tick.
  });
  void sub.subscribe(WAKEUP_CHANNEL).catch(() => {});
  void sub.psubscribe(`${DEBUG_RESULT_CHANNEL_PREFIX}*`).catch(() => {});
  sub.on("pmessage", (_pattern, channel, message) => {
    if (channel.startsWith(DEBUG_RESULT_CHANNEL_PREFIX)) {
      getWakeupEmitter().emit(channel, message);
    }
  });
  globalWakeup.judgeWakeupSubscriber = sub;
}

export async function closeWakeupSubscriber(): Promise<void> {
  const sub = globalWakeup.judgeWakeupSubscriber;
  globalWakeup.judgeWakeupSubscriber = undefined;
  globalWakeup.judgeWakeupSubscribed = false;
  if (sub && sub.status !== "end") {
    try {
      await sub.quit();
    } catch {
      sub.disconnect();
    }
  }
}

export function notifyLocalWakeup(pool: string = DEFAULT_JUDGE_POOL) {
  getWakeupEmitter().emit("wakeup", pool);
}

export async function waitForWakeup(
  pools: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (timeoutMs <= 0 || signal?.aborted) return false;
  ensureWakeupSubscriber();
  const poolSet = new Set(pools);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const emitter = getWakeupEmitter();

    const finish = (woken: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      emitter.off("wakeup", onWakeup);
      signal?.removeEventListener("abort", onAbort);
      resolve(woken);
    };

    const onWakeup = (pool: string) => {
      if (pool === "*" || poolSet.has(pool)) finish(true);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);

    emitter.on("wakeup", onWakeup);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function waitForDebugResult(
  debugId: string,
  redisRead: { get(key: string): Promise<string | null> },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const key = `${DEBUG_RESULT_KEY_PREFIX}${debugId}`;
  const existing = await redisRead.get(key);
  if (existing) return existing;

  ensureWakeupSubscriber();
  const channel = `${DEBUG_RESULT_CHANNEL_PREFIX}${debugId}`;
  const emitter = getWakeupEmitter();

  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      clearInterval(pollTimer);
      emitter.off(channel, onMessage);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };

    const onMessage = (payload: string) => finish(payload);
    const onAbort = () => finish(null);
    const deadlineTimer = setTimeout(() => finish(null), timeoutMs);
    const pollTimer = setInterval(() => {
      void redisRead.get(key).then((val) => {
        if (val) finish(val);
      }).catch(() => {});
    }, 500);

    emitter.on(channel, onMessage);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createJudgeDispatcher(redis: DispatcherRedis) {
  return {
    async enqueue(params: {
      jobId: string;
      kind: JudgeJobKind;
      refId: string;
      pool?: string | null;
      priority: JudgePriority;
      payload?: string;
      maxAttempts?: number;
      nowMs?: number;
    }): Promise<EnqueueOutcome> {
      const pool = normalizePoolNames([params.pool || DEFAULT_JUDGE_POOL])[0];
      const nowMs = params.nowMs ?? Date.now();
      const score = computeQueueScore(params.priority, nowMs);
      const maxAttempts = params.maxAttempts ?? (params.kind === "SAMPLE_DEBUG" ? 1 : 3);
      const outcome = (await redis.eval(
        ENQUEUE_SCRIPT,
        4,
        jobKeyOf(params.jobId),
        waitingKeyOf(pool),
        KEY_POOLS,
        KEY_ACTIVE,
        params.jobId,
        params.kind,
        pool,
        params.refId,
        score,
        maxAttempts,
        params.payload ?? "",
        nowMs,
      )) as EnqueueOutcome;

      if (outcome === "enqueued") {
        await redis.publish(WAKEUP_CHANNEL, pool).catch(() => {});
        notifyLocalWakeup(pool);
      }
      return outcome;
    },

    async claim(params: {
      nodeId: string;
      pools: string[];
      leaseMs?: number;
      nowMs?: number;
    }): Promise<ClaimedJobRecord | null> {
      const pools = normalizePoolNames(params.pools);
      const leaseMs = params.leaseMs ?? DEFAULT_LEASE_MS;
      const nowMs = params.nowMs ?? Date.now();
      const leaseToken = randomUUID();

      const res = (await redis.eval(
        CLAIM_SCRIPT,
        1,
        KEY_ACTIVE,
        params.nodeId,
        leaseToken,
        nowMs,
        leaseMs,
        pools.length,
        ...pools,
      )) as string[] | null;

      if (!Array.isArray(res) || res.length < 7) return null;
      return {
        jobId: res[0],
        kind: res[1] as JudgeJobKind,
        pool: res[2],
        refId: res[3],
        payload: res[4],
        attempts: Number(res[5]),
        leaseToken,
        leaseExpiresAt: Number(res[6]),
      };
    },

    async renewLease(params: {
      jobId: string;
      leaseToken: string;
      leaseMs?: number;
      nowMs?: number;
    }): Promise<number | null> {
      const expiresAt = (params.nowMs ?? Date.now()) + (params.leaseMs ?? DEFAULT_LEASE_MS);
      const result = Number(
        await redis.eval(
          RENEW_SCRIPT,
          2,
          jobKeyOf(params.jobId),
          KEY_ACTIVE,
          params.jobId,
          params.leaseToken,
          expiresAt,
        ),
      );
      return result > 0 ? result : null;
    },

    async complete(params: {
      jobId: string;
      leaseToken: string;
      nowMs?: number;
      ttlSeconds?: number;
    }): Promise<boolean> {
      const result = Number(
        await redis.eval(
          COMPLETE_SCRIPT,
          3,
          jobKeyOf(params.jobId),
          KEY_ACTIVE,
          KEY_STATS,
          params.jobId,
          params.leaseToken,
          params.nowMs ?? Date.now(),
          params.ttlSeconds ?? 24 * 3600,
        ),
      );
      return result === 1;
    },

    async fail(params: {
      jobId: string;
      leaseToken: string;
      retryable: boolean;
      nowMs?: number;
      ttlSeconds?: number;
    }): Promise<{ status: "conflict" | "requeued" | "failed"; kind: JudgeJobKind | ""; refId: string; attempts: number }> {
      const res = (await redis.eval(
        FAIL_SCRIPT,
        3,
        jobKeyOf(params.jobId),
        KEY_ACTIVE,
        KEY_STATS,
        params.jobId,
        params.leaseToken,
        params.retryable ? 1 : 0,
        params.nowMs ?? Date.now(),
        params.ttlSeconds ?? 7 * 24 * 3600,
      )) as string[];

      const status = (res?.[0] ?? "conflict") as "conflict" | "requeued" | "failed";
      const pool = res?.[4] || DEFAULT_JUDGE_POOL;
      if (status === "requeued") {
        await redis.publish(WAKEUP_CHANNEL, pool).catch(() => {});
        notifyLocalWakeup(pool);
      }
      return {
        status,
        kind: (res?.[1] ?? "") as JudgeJobKind | "",
        refId: res?.[2] ?? "",
        attempts: Number(res?.[3] ?? 0),
      };
    },

    async notifyPools(pools: string[]): Promise<void> {
      const uniquePools = new Set(pools.filter(Boolean));
      for (const pool of uniquePools) {
        await redis.publish(WAKEUP_CHANNEL, pool).catch(() => {});
        notifyLocalWakeup(pool);
      }
    },

    async reapExpiredLeases(params?: {
      nowMs?: number;
      batchSize?: number;
      failTtlSeconds?: number;
      deferWakeup?: boolean;
    }): Promise<ReapedJobEvent[]> {
      const raw = (await redis.eval(
        REAP_EXPIRED_SCRIPT,
        2,
        KEY_ACTIVE,
        KEY_STATS,
        params?.nowMs ?? Date.now(),
        params?.batchSize ?? 50,
        params?.failTtlSeconds ?? 7 * 24 * 3600,
      )) as string[][] | null;

      if (!Array.isArray(raw)) return [];
      const events: ReapedJobEvent[] = raw.map((row) => ({
        jobId: row[0],
        action: row[1] as "requeued" | "failed",
        kind: row[2] as JudgeJobKind,
        refId: row[3],
        attempts: Number(row[4]),
        pool: row[5] || DEFAULT_JUDGE_POOL,
        expiredLeaseToken: row[6] || "",
      }));

      if (!params?.deferWakeup) {
        const requeuedPools = new Set(events.filter((e) => e.action === "requeued").map((e) => e.pool));
        for (const pool of requeuedPools) {
          await redis.publish(WAKEUP_CHANNEL, pool).catch(() => {});
          notifyLocalWakeup(pool);
        }
      }
      return events;
    },

    async getJobMeta(jobId: string): Promise<Record<string, string> | null> {
      const data = await redis.hgetall(jobKeyOf(jobId));
      return data && Object.keys(data).length > 0 ? data : null;
    },

    async getJobState(jobId: string): Promise<string> {
      const state = await redis.hget(jobKeyOf(jobId), "state");
      return state ?? "unknown";
    },

    async removeJob(jobId: string): Promise<void> {
      const pool = (await redis.hget(jobKeyOf(jobId), "pool")) || DEFAULT_JUDGE_POOL;
      await Promise.all([
        redis.zrem(waitingKeyOf(pool), jobId),
        redis.zrem(KEY_ACTIVE, jobId),
        redis.del(jobKeyOf(jobId)),
      ]);
    },

    async getStats(): Promise<Record<string, number>> {
      const [pools, active, stats] = await Promise.all([
        redis.smembers(KEY_POOLS),
        redis.zcard(KEY_ACTIVE),
        redis.hgetall(KEY_STATS),
      ]);
      const poolNames = pools.length > 0 ? pools : [DEFAULT_JUDGE_POOL];
      const waitingCounts = await Promise.all(poolNames.map((p) => redis.zcard(waitingKeyOf(p))));
      const waiting = waitingCounts.reduce((sum, n) => sum + n, 0);
      return {
        waiting,
        active,
        completed: Number(stats.completed || 0),
        failed: Number(stats.failed || 0),
        delayed: 0,
      };
    },
  };
}
