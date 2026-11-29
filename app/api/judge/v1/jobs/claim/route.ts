import { NextResponse } from "next/server";
import { JudgeNodeStatus, Verdict } from "@/lib/generated/prisma/enums";
import { authenticateJudgeNode } from "@/lib/judge-auth";
import { waitForWakeup } from "@/lib/judge-dispatcher";
import {
  DEFAULT_JUDGE_POOL,
  DEFAULT_LEASE_MS,
  MAX_CLAIM_WAIT_MS,
  normalizePoolNames,
  type JudgeClaimRequest,
  type JudgeConfigPayload,
  type JudgeJobManifest,
} from "@/lib/judge-protocol";
import { prisma } from "@/lib/prisma";
import { syncProblemDataVersion } from "@/lib/problem-bundle-store";
import { judgeDispatcher } from "@/lib/queue";
import type { SampleDebugQueuedPayload } from "@/lib/judge-debug";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await authenticateJudgeNode(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  const { node } = auth;

  if (node.status !== JudgeNodeStatus.ENABLED) {
    return new NextResponse(null, { status: 204 });
  }

  let body: JudgeClaimRequest = {};
  try {
    const text = await request.text();
    if (text.trim()) body = JSON.parse(text) as JudgeClaimRequest;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const nodePools = normalizePoolNames(node.pools);
  const requestedPools = body.pools ? normalizePoolNames(body.pools) : nodePools;
  const allowedPools = requestedPools.filter((p) => nodePools.includes(p));
  const claimPools = allowedPools.length > 0 ? allowedPools : [DEFAULT_JUDGE_POOL].filter((p) => nodePools.includes(p));
  if (claimPools.length === 0) {
    return new NextResponse(null, { status: 204 });
  }

  const rawWait = Number(body.waitMs ?? 20_000);
  const waitMs = Number.isFinite(rawWait)
    ? Math.max(0, Math.min(MAX_CLAIM_WAIT_MS, Math.floor(rawWait)))
    : 20_000;
  const deadline = Date.now() + waitMs;

  let checkedInitialStatus = true;
  while (true) {
    if (!checkedInitialStatus) {
      // Re-check node status after waking from a long-poll so DRAINING/DISABLED takes effect immediately.
      const fresh = await prisma.judgeNode.findUnique({
        where: { id: node.id },
        select: { status: true },
      });
      if (!fresh || fresh.status !== JudgeNodeStatus.ENABLED) {
        return new NextResponse(null, { status: 204 });
      }
    }
    checkedInitialStatus = false;

    const claimed = await judgeDispatcher.claim({
      nodeId: node.id,
      pools: claimPools,
      leaseMs: DEFAULT_LEASE_MS,
    });

    if (claimed) {
      if (claimed.kind === "SAMPLE_DEBUG") {
        let payload: SampleDebugQueuedPayload;
        try {
          payload = JSON.parse(claimed.payload) as SampleDebugQueuedPayload;
        } catch {
          await judgeDispatcher.fail({
            jobId: claimed.jobId,
            leaseToken: claimed.leaseToken,
            retryable: false,
          });
          continue;
        }

        const manifest: JudgeJobManifest = {
          kind: "SAMPLE_DEBUG",
          jobId: claimed.jobId,
          leaseToken: claimed.leaseToken,
          leaseMs: DEFAULT_LEASE_MS,
          debugId: payload.debugId,
          problem: payload.problem,
          language: payload.language,
          code: payload.code,
        };
        return NextResponse.json(manifest, { headers: { "Cache-Control": "no-store" } });
      }

      // kind === "SUBMISSION"
      const submission = await prisma.submission.findUnique({
        where: { id: claimed.refId },
        include: { problem: true },
      });

      if (!submission) {
        await judgeDispatcher.complete({
          jobId: claimed.jobId,
          leaseToken: claimed.leaseToken,
        });
        continue;
      }

      if (submission.verdict !== Verdict.PENDING && submission.verdict !== Verdict.JUDGING) {
        await judgeDispatcher.complete({
          jobId: claimed.jobId,
          leaseToken: claimed.leaseToken,
        });
        continue;
      }

      let dataVersion = submission.problem.dataVersion;
      let syncedBundle = false;
      if (!dataVersion) {
        syncedBundle = true;
        const renewIntervalMs = Math.min(15_000, Math.max(5_000, Math.floor(DEFAULT_LEASE_MS / 3)));
        const renewTimer = setInterval(() => {
          void judgeDispatcher
            .renewLease({
              jobId: claimed.jobId,
              leaseToken: claimed.leaseToken,
              leaseMs: DEFAULT_LEASE_MS,
            })
            .catch(() => {});
        }, renewIntervalMs);
        renewTimer.unref();
        try {
          dataVersion = await syncProblemDataVersion(submission.problem.id);
        } catch (error) {
          await judgeDispatcher
            .fail({
              jobId: claimed.jobId,
              leaseToken: claimed.leaseToken,
              retryable: true,
            })
            .catch(() => {});
          throw error;
        } finally {
          clearInterval(renewTimer);
        }
      }

      if (!dataVersion) {
        await judgeDispatcher.complete({
          jobId: claimed.jobId,
          leaseToken: claimed.leaseToken,
        });
        await prisma.submission.updateMany({
          where: {
            id: submission.id,
            verdict: { in: [Verdict.PENDING, Verdict.JUDGING] },
          },
          data: {
            verdict: Verdict.SYSTEM_ERROR,
            errorMessage: "Problem has no test data files configured.",
            judgeNodeId: node.id,
            judgeAttemptToken: null,
          },
        });
        continue;
      }

      if (request.signal.aborted) {
        await judgeDispatcher
          .fail({
            jobId: claimed.jobId,
            leaseToken: claimed.leaseToken,
            retryable: true,
          })
          .catch(() => {});
        return new NextResponse(null, { status: 204 });
      }

      if (syncedBundle) {
        const renewed = await judgeDispatcher.renewLease({
          jobId: claimed.jobId,
          leaseToken: claimed.leaseToken,
          leaseMs: DEFAULT_LEASE_MS,
        });
        if (!renewed) {
          // Lease was already expired and superseded while preparing the bundle; never clobber DB.
          continue;
        }
      }

      const markedJudging = await prisma.submission.updateMany({
        where: {
          id: submission.id,
          verdict: { in: [Verdict.PENDING, Verdict.JUDGING] },
        },
        data: {
          verdict: Verdict.JUDGING,
          judgeNodeId: node.id,
          judgeAttemptToken: claimed.leaseToken,
        },
      });
      if (markedJudging.count === 0) {
        await judgeDispatcher.complete({
          jobId: claimed.jobId,
          leaseToken: claimed.leaseToken,
        });
        continue;
      }

      const manifest: JudgeJobManifest = {
        kind: "SUBMISSION",
        jobId: claimed.jobId,
        leaseToken: claimed.leaseToken,
        leaseMs: DEFAULT_LEASE_MS,
        submissionId: submission.id,
        problem: {
          id: submission.problem.id,
          type: submission.problem.type,
          defaultTimeLimit: submission.problem.defaultTimeLimit,
          defaultMemoryLimit: submission.problem.defaultMemoryLimit,
          judgeConfig: (submission.problem.judgeConfig ?? null) as JudgeConfigPayload | null,
          dataVersion,
        },
        language: submission.language,
        code: submission.code,
      };
      return NextResponse.json(manifest, { headers: { "Cache-Control": "no-store" } });
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0 || request.signal.aborted) {
      return new NextResponse(null, { status: 204 });
    }

    // Wake immediately on Redis Pub/Sub enqueue, with a 2.5s safety fallback poll.
    await waitForWakeup(claimPools, Math.min(remaining, 2500), request.signal);
    if (request.signal.aborted) {
      return new NextResponse(null, { status: 204 });
    }
  }
}
