import { randomUUID } from "node:crypto";
import { ContestStatus, Verdict } from "./generated/prisma/enums";
import {
  DEBUG_RESULT_CHANNEL_PREFIX,
  DEBUG_RESULT_KEY_PREFIX,
  type ReapedJobEvent,
} from "./judge-dispatcher";
import type { DebugAllSamplesResult } from "./judge-protocol";

export interface ControlPlaneSchedulerDeps {
  instanceId: string;
  tryAcquireLease: (ownerId: string) => Promise<boolean>;
  updateContests: (now: Date) => Promise<{ started: number; ended: number }>;
  reapExpiredLeases: (nowMs: number) => Promise<ReapedJobEvent[]>;
  reconcileRequeuedSubmission: (submissionId: string, expiredLeaseToken: string) => Promise<void>;
  reconcileFailedSubmission: (submissionId: string, attempts: number, expiredLeaseToken: string) => Promise<void>;
  reconcileFailedDebug: (debugId: string) => Promise<void>;
  notifyPools?: (pools: string[]) => Promise<void>;
}

/**
 * Executes one control-plane scheduler tick (leader-elected via Redis lease):
 * 1. Advances contest lifecycle PENDING -> RUNNING -> ENDED
 * 2. Reaps expired remote judge leases (requeueing or marking terminal SYSTEM_ERROR)
 */
export async function runControlPlaneSchedulerTick(
  deps: ControlPlaneSchedulerDeps,
  now = new Date(),
): Promise<{ isLeader: boolean; started: number; ended: number; reaped: number }> {
  const acquired = await deps.tryAcquireLease(deps.instanceId);
  if (!acquired) {
    return { isLeader: false, started: 0, ended: 0, reaped: 0 };
  }

  const { started, ended } = await deps.updateContests(now);
  const reapedEvents = await deps.reapExpiredLeases(now.getTime());
  const requeuedPools = new Set<string>();

  for (const event of reapedEvents) {
    try {
      if (event.kind === "SUBMISSION") {
        if (event.action === "requeued") {
          await deps.reconcileRequeuedSubmission(event.refId, event.expiredLeaseToken);
          requeuedPools.add(event.pool);
        } else {
          await deps.reconcileFailedSubmission(event.refId, event.attempts, event.expiredLeaseToken);
        }
      } else if (event.kind === "SAMPLE_DEBUG") {
        if (event.action === "requeued") {
          requeuedPools.add(event.pool);
        } else {
          await deps.reconcileFailedDebug(event.refId);
        }
      }
    } catch (error) {
      console.error("[ControlPlaneScheduler] Failed to reconcile reaped job", event, error);
      if (event.action === "requeued") {
        requeuedPools.add(event.pool);
      }
    }
  }

  if (requeuedPools.size > 0 && deps.notifyPools) {
    await deps.notifyPools([...requeuedPools]);
  }

  return { isLeader: true, started, ended, reaped: reapedEvents.length };
}

const globalScheduler = globalThis as unknown as {
  controlPlaneSchedulerStarted?: boolean;
  controlPlaneSchedulerTimer?: ReturnType<typeof setInterval>;
};

export function startControlPlaneScheduler() {
  if (globalScheduler.controlPlaneSchedulerStarted) return;
  if (process.env.DISABLE_EMBEDDED_SCHEDULER === "1") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;

  globalScheduler.controlPlaneSchedulerStarted = true;
  const instanceId = `web-${process.pid}-${randomUUID().slice(0, 8)}`;

  const tick = async () => {
    try {
      const [{ prisma }, { redis }, { judgeDispatcher }, { tryAcquireSchedulerLease }] = await Promise.all([
        import("./prisma"),
        import("./redis"),
        import("./queue"),
        import("./worker-registry"),
      ]);

      const summary = await runControlPlaneSchedulerTick({
        instanceId,
        tryAcquireLease: tryAcquireSchedulerLease,
        updateContests: async (now) => {
          const startResult = await prisma.contest.updateMany({
            where: { status: ContestStatus.PENDING, startTime: { lte: now } },
            data: { status: ContestStatus.RUNNING },
          });
          const endResult = await prisma.contest.updateMany({
            where: { status: ContestStatus.RUNNING, endTime: { lte: now } },
            data: { status: ContestStatus.ENDED },
          });
          return { started: startResult.count, ended: endResult.count };
        },
        reapExpiredLeases: (nowMs) => judgeDispatcher.reapExpiredLeases({ nowMs, deferWakeup: true }),
        reconcileRequeuedSubmission: async (submissionId, expiredLeaseToken) => {
          await prisma.submission.updateMany({
            where: {
              id: submissionId,
              verdict: Verdict.JUDGING,
              ...(expiredLeaseToken ? { judgeAttemptToken: expiredLeaseToken } : {}),
            },
            data: { verdict: Verdict.PENDING, judgeAttemptToken: null },
          });
        },
        reconcileFailedSubmission: async (submissionId, attempts, expiredLeaseToken) => {
          await prisma.submission.updateMany({
            where: {
              id: submissionId,
              verdict: { in: [Verdict.PENDING, Verdict.JUDGING] },
              ...(expiredLeaseToken
                ? { OR: [{ judgeAttemptToken: expiredLeaseToken }, { judgeAttemptToken: null }] }
                : {}),
            },
            data: {
              verdict: Verdict.SYSTEM_ERROR,
              judgeAttemptToken: null,
              errorMessage: `Judge node lease expired after ${attempts} attempt(s). Please rejudge.`,
            },
          });
          await redis.del(`submission:${submissionId}:progress`).catch(() => {});
        },
        notifyPools: (pools) => judgeDispatcher.notifyPools(pools),
        reconcileFailedDebug: async (debugId) => {
          const payload: DebugAllSamplesResult = {
            compile: { ok: false, message: "Judge node lost connection while debugging samples." },
            results: [],
            summary: { total: 0, passed: 0 },
          };
          const serialized = JSON.stringify(payload);
          await redis.set(`${DEBUG_RESULT_KEY_PREFIX}${debugId}`, serialized, "EX", 120).catch(() => {});
          await redis.publish(`${DEBUG_RESULT_CHANNEL_PREFIX}${debugId}`, serialized).catch(() => {});
        },
      });

      if (summary.started > 0) {
        console.log(`[ControlPlaneScheduler] Started ${summary.started} contest(s).`);
      }
      if (summary.ended > 0) {
        console.log(`[ControlPlaneScheduler] Ended ${summary.ended} contest(s).`);
      }
      if (summary.reaped > 0) {
        console.warn(`[ControlPlaneScheduler] Reaped ${summary.reaped} expired judge lease(s).`);
      }
    } catch (error) {
      // Transient DB/Redis outages must not crash the Web server.
      const err = error as { code?: string };
      if (err?.code !== "P2021") {
        console.error("[ControlPlaneScheduler] Tick failed:", error);
      }
    }
  };

  void tick();
  const timer = setInterval(() => {
    void tick();
  }, 2000);
  timer.unref();
  globalScheduler.controlPlaneSchedulerTimer = timer;
}
