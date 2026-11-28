import { NextResponse } from "next/server";
import { authenticateJudgeNode } from "@/lib/judge-auth";
import {
  DEFAULT_LEASE_MS,
  isJudgeVerdict,
  type JudgeProgressRequest,
  type JudgeProgressResponse,
} from "@/lib/judge-protocol";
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

  const { jobId } = await params;
  let body: JudgeProgressRequest;
  try {
    body = (await request.json()) as JudgeProgressRequest;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  if (
    !body ||
    typeof body.leaseToken !== "string" ||
    !body.leaseToken ||
    !isJudgeVerdict(body.verdict) ||
    typeof body.passedTests !== "number" ||
    typeof body.totalTests !== "number"
  ) {
    return NextResponse.json({ error: "Malformed progress payload." }, { status: 400 });
  }

  const meta = await judgeDispatcher.getJobMeta(jobId);
  if (!meta) {
    return NextResponse.json({ error: "Job not found." }, { status: 404 });
  }

  const leaseExpiresAt = await judgeDispatcher.renewLease({
    jobId,
    leaseToken: body.leaseToken,
    leaseMs: DEFAULT_LEASE_MS,
  });
  if (!leaseExpiresAt) {
    return NextResponse.json({ error: "Lease expired or conflict." }, { status: 409 });
  }

  if (meta.kind === "SUBMISSION" && meta.refId) {
    await redis
      .set(
        `submission:${meta.refId}:progress`,
        JSON.stringify({
          verdict: body.verdict,
          passedTests: Math.max(0, Math.floor(body.passedTests)),
          totalTests: Math.max(0, Math.floor(body.totalTests)),
          finished: body.finished === true,
        }),
        "EX",
        3600,
      )
      .catch(() => {});
  }

  const response: JudgeProgressResponse = { ok: true, leaseExpiresAt };
  return NextResponse.json(response);
}
