import { NextResponse } from "next/server";
import { Verdict } from "@/lib/generated/prisma/enums";
import { authenticateJudgeNode } from "@/lib/judge-auth";
import {
  DEBUG_RESULT_CHANNEL_PREFIX,
  DEBUG_RESULT_KEY_PREFIX,
} from "@/lib/judge-dispatcher";
import {
  DEFAULT_LEASE_MS,
  isTerminalVerdict,
  type JudgeResultRequest,
  type JudgeResultResponse,
} from "@/lib/judge-protocol";
import { prisma } from "@/lib/prisma";
import { judgeDispatcher } from "@/lib/queue";
import { redis } from "@/lib/redis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_ERROR_MESSAGE_LEN = 64 * 1024;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> },
) {
  const auth = await authenticateJudgeNode(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  const { node } = auth;
  const { jobId } = await params;

  let body: JudgeResultRequest;
  try {
    body = (await request.json()) as JudgeResultRequest;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  if (!body || typeof body.leaseToken !== "string" || !body.leaseToken) {
    return NextResponse.json({ error: "Missing leaseToken." }, { status: 400 });
  }

  const meta = await judgeDispatcher.getJobMeta(jobId);
  if (!meta) {
    return NextResponse.json(
      { accepted: false, reason: "Job not found." } satisfies JudgeResultResponse,
      { status: 404 },
    );
  }

  if (body.kind === "SUBMISSION") {
    const result = body.result;
    if (!result || !isTerminalVerdict(result.verdict)) {
      return NextResponse.json({ error: "Invalid submission verdict." }, { status: 400 });
    }

    // Verify lease ownership and extend it before writing Postgres so the reaper cannot
    // expire the lease mid-transaction, and DB failures never prematurely complete Redis.
    const renewed = await judgeDispatcher.renewLease({
      jobId,
      leaseToken: body.leaseToken,
      leaseMs: DEFAULT_LEASE_MS,
    });
    if (!renewed) {
      return NextResponse.json(
        { accepted: false, reason: "Lease expired or already completed." } satisfies JudgeResultResponse,
        { status: 409 },
      );
    }

    const submissionId = meta.refId;
    const verdict = result.verdict as Verdict;
    const timeUsed = Number.isFinite(result.timeUsed) ? Math.max(0, Math.floor(result.timeUsed)) : 0;
    const memoryUsed = Number.isFinite(result.memoryUsed) ? Math.max(0, Math.floor(result.memoryUsed)) : 0;
    const passedTests = Number.isFinite(result.passedTests) ? Math.max(0, Math.floor(result.passedTests)) : 0;
    const totalTests = Number.isFinite(result.totalTests) ? Math.max(0, Math.floor(result.totalTests)) : 0;
    const errorMessage = typeof result.errorMessage === "string"
      ? result.errorMessage.slice(0, MAX_ERROR_MESSAGE_LEN)
      : "";

    const updated = await prisma.submission.updateMany({
      where: {
        id: submissionId,
        judgeAttemptToken: body.leaseToken,
      },
      data: {
        verdict,
        timeUsed,
        memoryUsed,
        errorMessage,
        passedTests,
        totalTests,
        judgeNodeId: node.id,
        judgeAttemptToken: null,
      },
    });

    if (updated.count === 0) {
      const current = await prisma.submission.findUnique({
        where: { id: submissionId },
        select: { verdict: true },
      });
      if (!current || (current.verdict !== Verdict.PENDING && current.verdict !== Verdict.JUDGING)) {
        await judgeDispatcher.complete({ jobId, leaseToken: body.leaseToken });
      }
      return NextResponse.json(
        { accepted: false, reason: "Submission attempt token superseded." } satisfies JudgeResultResponse,
        { status: 409 },
      );
    }

    await judgeDispatcher.complete({
      jobId,
      leaseToken: body.leaseToken,
    });

    if (verdict === Verdict.SYSTEM_ERROR) {
      await redis.del(`submission:${submissionId}:progress`).catch(() => {});
    } else {
      await redis
        .set(
          `submission:${submissionId}:progress`,
          JSON.stringify({
            verdict,
            passedTests,
            totalTests,
            finished: true,
          }),
          "EX",
          3600,
        )
        .catch(() => {});
    }

    return NextResponse.json({ accepted: true } satisfies JudgeResultResponse);
  }

  if (body.kind === "SAMPLE_DEBUG") {
    const completed = await judgeDispatcher.complete({
      jobId,
      leaseToken: body.leaseToken,
    });
    if (!completed) {
      return NextResponse.json(
        { accepted: false, reason: "Debug lease expired." } satisfies JudgeResultResponse,
        { status: 409 },
      );
    }

    const debugId = meta.refId;
    const serialized = JSON.stringify(body.result);
    await redis.set(`${DEBUG_RESULT_KEY_PREFIX}${debugId}`, serialized, "EX", 120);
    await redis.publish(`${DEBUG_RESULT_CHANNEL_PREFIX}${debugId}`, serialized).catch(() => {});
    return NextResponse.json({ accepted: true } satisfies JudgeResultResponse);
  }

  return NextResponse.json({ error: "Unsupported job kind." }, { status: 400 });
}
