import assert from "node:assert/strict";
import test from "node:test";
import {
  closeWakeupSubscriber,
  computeQueueScore,
  createJudgeDispatcher,
  notifyLocalWakeup,
  waitForWakeup,
  type DispatcherRedis,
} from "./judge-dispatcher";
import { runControlPlaneSchedulerTick } from "./control-plane-scheduler";

test("priority queue scores strictly order debug < submission < rejudge, FIFO within priority", () => {
  const t1 = 1_700_000_000_000;
  const t2 = t1 + 5000;
  assert.ok(computeQueueScore("debug", t2) < computeQueueScore("submission", t1));
  assert.ok(computeQueueScore("submission", t2) < computeQueueScore("rejudge", t1));
  assert.ok(computeQueueScore("submission", t1) < computeQueueScore("submission", t2));
});

test("dispatcher enqueue publishes wakeup on new job and stays silent on duplicates", async () => {
  const published: Array<[string, string]> = [];
  let nextOutcome = "enqueued";
  const fakeRedis: DispatcherRedis = {
    eval: async () => nextOutcome,
    publish: async (channel, message) => {
      published.push([channel, message]);
      return 1;
    },
    hget: async () => null,
    hgetall: async () => ({}),
    smembers: async () => [],
    zcard: async () => 0,
    del: async () => 0,
    zrem: async () => 0,
  };
  const dispatcher = createJudgeDispatcher(fakeRedis);

  assert.equal(
    await dispatcher.enqueue({
      jobId: "judge-sub-1",
      kind: "SUBMISSION",
      refId: "1",
      pool: "icpc-lab",
      priority: "submission",
    }),
    "enqueued",
  );
  assert.equal(published.length, 1);
  assert.equal(published[0][1], "icpc-lab");

  nextOutcome = "already-active";
  assert.equal(
    await dispatcher.enqueue({
      jobId: "judge-sub-1",
      kind: "SUBMISSION",
      refId: "1",
      pool: "icpc-lab",
      priority: "submission",
    }),
    "already-active",
  );
  assert.equal(published.length, 1);
});

test("dispatcher fail distinguishes requeued, terminal failure, and lease conflict", async () => {
  const published: string[] = [];
  let scriptReturn: string[] = ["requeued", "SUBMISSION", "sub-1", "1", "default"];
  const fakeRedis: DispatcherRedis = {
    eval: async () => scriptReturn,
    publish: async (_c, msg) => {
      published.push(msg);
      return 1;
    },
    hget: async () => null,
    hgetall: async () => ({}),
    smembers: async () => [],
    zcard: async () => 0,
    del: async () => 0,
    zrem: async () => 0,
  };
  const dispatcher = createJudgeDispatcher(fakeRedis);

  const req = await dispatcher.fail({ jobId: "judge-sub-sub-1", leaseToken: "tok", retryable: true });
  assert.equal(req.status, "requeued");
  assert.deepEqual(published, ["default"]);

  scriptReturn = ["conflict", "", "", "0"];
  const conflict = await dispatcher.fail({ jobId: "judge-sub-sub-1", leaseToken: "stale", retryable: false });
  assert.equal(conflict.status, "conflict");
});

test("control-plane scheduler skips work without leader lease and reconciles reaped leases before notifying pools", async () => {
  const order: string[] = [];
  const requeued: Array<[string, string]> = [];
  const failedSubs: Array<[string, number, string]> = [];
  const failedDebugs: string[] = [];
  const notifiedPools: string[][] = [];
  let contestsUpdated = 0;

  const nonLeader = await runControlPlaneSchedulerTick({
    instanceId: "web-1",
    tryAcquireLease: async () => false,
    updateContests: async () => {
      contestsUpdated++;
      return { started: 0, ended: 0 };
    },
    reapExpiredLeases: async () => [],
    reconcileRequeuedSubmission: async () => {},
    reconcileFailedSubmission: async () => {},
    reconcileFailedDebug: async () => {},
    notifyPools: async () => {},
  });
  assert.equal(nonLeader.isLeader, false);
  assert.equal(contestsUpdated, 0);

  const leader = await runControlPlaneSchedulerTick({
    instanceId: "web-1",
    tryAcquireLease: async () => true,
    updateContests: async () => {
      contestsUpdated++;
      return { started: 1, ended: 2 };
    },
    reapExpiredLeases: async () => [
      {
        jobId: "j1",
        action: "requeued",
        kind: "SUBMISSION",
        refId: "sub-a",
        attempts: 1,
        pool: "default",
        expiredLeaseToken: "tok-expired-a",
      },
      {
        jobId: "j2",
        action: "failed",
        kind: "SUBMISSION",
        refId: "sub-b",
        attempts: 3,
        pool: "default",
        expiredLeaseToken: "tok-expired-b",
      },
      {
        jobId: "j3",
        action: "failed",
        kind: "SAMPLE_DEBUG",
        refId: "dbg-c",
        attempts: 1,
        pool: "default",
        expiredLeaseToken: "tok-expired-c",
      },
    ],
    reconcileRequeuedSubmission: async (id, tok) => {
      order.push(`reconcile:${id}`);
      requeued.push([id, tok]);
    },
    reconcileFailedSubmission: async (id, attempts, tok) => {
      order.push(`fail:${id}`);
      failedSubs.push([id, attempts, tok]);
    },
    reconcileFailedDebug: async (id) => {
      order.push(`debug:${id}`);
      failedDebugs.push(id);
    },
    notifyPools: async (pools) => {
      order.push(`notify:${pools.join(",")}`);
      notifiedPools.push(pools);
    },
  });

  assert.equal(leader.isLeader, true);
  assert.equal(leader.started, 1);
  assert.equal(leader.ended, 2);
  assert.equal(leader.reaped, 3);
  assert.deepEqual(requeued, [["sub-a", "tok-expired-a"]]);
  assert.deepEqual(failedSubs, [["sub-b", 3, "tok-expired-b"]]);
  assert.deepEqual(failedDebugs, ["dbg-c"]);
  assert.deepEqual(notifiedPools, [["default"]]);
  assert.deepEqual(order, ["reconcile:sub-a", "fail:sub-b", "debug:dbg-c", "notify:default"]);
});

test("reapExpiredLeases parses expiredLeaseToken and respects deferWakeup", async () => {
  const published: string[] = [];
  const fakeRedis: DispatcherRedis = {
    eval: async () => [
      ["judge-sub-1", "requeued", "SUBMISSION", "sub-1", "1", "default", "lease-old-1"],
    ],
    publish: async (_c, msg) => {
      published.push(msg);
      return 1;
    },
    hget: async () => null,
    hgetall: async () => ({}),
    smembers: async () => [],
    zcard: async () => 0,
    del: async () => 0,
    zrem: async () => 0,
  };
  const dispatcher = createJudgeDispatcher(fakeRedis);

  const deferred = await dispatcher.reapExpiredLeases({ deferWakeup: true });
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0].expiredLeaseToken, "lease-old-1");
  assert.deepEqual(published, []);

  await dispatcher.notifyPools(["default", "default"]);
  assert.deepEqual(published, ["default"]);
});

test("local wakeup resolves immediately on matching pool and aborts cleanly", async (t) => {
  t.after(() => closeWakeupSubscriber());
  const controller = new AbortController();
  const abortPromise = waitForWakeup(["icpc"], 5000, controller.signal);
  controller.abort();
  assert.equal(await abortPromise, false);

  const wakePromise = waitForWakeup(["icpc"], 5000);
  setTimeout(() => notifyLocalWakeup("icpc"), 10);
  assert.equal(await wakePromise, true);
});
