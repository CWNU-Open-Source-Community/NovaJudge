import { NextResponse } from "next/server";
import { Verdict } from "@/lib/generated/prisma/enums";
import { authenticateJudgeNode } from "@/lib/judge-auth";
import {
  DEBUG_RESULT_CHANNEL_PREFIX,
  DEBUG_RESULT_KEY_PREFIX,
} from "@/lib/judge-dispatcher";
import type {
  DebugAllSamplesResult,
  JudgeFailRequest,
  JudgeFailResponse,
} from "@/lib/judge-protocol";
import { prisma } from "@/lib/prisma";
import { judgeDispatcher } from "@/lib/queue";
import { redis } from "@/lib/redis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

  let body: JudgeFailRequest;
  try {
    body = (await request.json()) as JudgeFailRequest;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  if (!body || typeof body.leaseToken !== "string" || !body.leaseToken) {
    return NextResponse.json({ error: "Missing leaseToken." }, { status: 400 });
  }

  const outcome = await judgeDispatcher.fail({
    jobId,
    leaseToken: body.leaseToken,
    retryable: body.retryable === true,
  });

  if (outcome.status === "conflict") {
    return NextResponse.json({ error: "Lease expired or conflict." }, { status: 409 });
  }

  const safeMessage = typeof body.message === "string" && body.message.trim()
    ? body.message.trim().slice(0, 4096)
    : "Judge node reported an execution error.";

  if (outcome.kind === "SUBMISSION" && outcome.refId) {
    if (outcome.status === "requeued") {
      await prisma.submission.updateMany({
        where: {
          id: outcome.refId,
          judgeAttemptToken: body.leaseToken,
        },
        data: {
          verdict: Verdict.PENDING,
          judgeAttemptToken: null,
        },
      });
    } else {
      await prisma.submission.updateMany({
        where: {
          id: outcome.refId,
          judgeAttemptToken: body.leaseToken,
        },
        data: {
          verdict: Verdict.SYSTEM_ERROR,
          errorMessage: `Judge node ${node.name} failed after ${outcome.attempts} attempt(s): ${safeMessage}`,
          judgeNodeId: node.id,
          judgeAttemptToken: null,
        },
      });
      await redis.del(`submission:${outcome.refId}:progress`).catch(() => {});
    }
  } else if (outcome.kind === "SAMPLE_DEBUG" && outcome.refId && outcome.status === "failed") {
    const debugPayload: DebugAllSamplesResult = {
      compile: { ok: false, message: safeMessage },
      results: [],
      summary: { total: 0, passed: 0 },
    };
    const serialized = JSON.stringify(debugPayload);
    await redis.set(`${DEBUG_RESULT_KEY_PREFIX}${outcome.refId}`, serialized, "EX", 120).catch(() => {});
    await redis.publish(`${DEBUG_RESULT_CHANNEL_PREFIX}${outcome.refId}`, serialized).catch(() => {});
  }

  return NextResponse.json({
    ok: true,
    requeued: outcome.status === "requeued",
  } satisfies JudgeFailResponse);
}
