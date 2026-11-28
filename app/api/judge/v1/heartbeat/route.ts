import { NextResponse } from "next/server";
import { Prisma } from "@/lib/generated/prisma/client";
import { authenticateJudgeNode } from "@/lib/judge-auth";
import type {
  JudgeHeartbeatRequest,
  JudgeHeartbeatResponse,
} from "@/lib/judge-protocol";
import { prisma } from "@/lib/prisma";
import { getPrimaryClientIp } from "@/lib/request-ip";
import { registerJudgeWorker, toWorkerActiveJobs } from "@/lib/worker-registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DB_METADATA_REFRESH_MS = 20_000;

export async function POST(request: Request) {
  const auth = await authenticateJudgeNode(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  const { node } = auth;

  let body: JudgeHeartbeatRequest;
  try {
    body = (await request.json()) as JudgeHeartbeatRequest;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  if (
    !body ||
    typeof body.hostname !== "string" ||
    typeof body.platform !== "string" ||
    typeof body.concurrency !== "number" ||
    body.concurrency <= 0
  ) {
    return NextResponse.json({ error: "Malformed heartbeat payload." }, { status: 400 });
  }

  const nowMs = Date.now();
  const clientIp = getPrimaryClientIp(request.headers) ?? node.lastIp ?? undefined;
  const activeJobs = Array.isArray(body.activeJobs) ? toWorkerActiveJobs(body.activeJobs) : [];

  await registerJudgeWorker({
    id: node.id,
    name: node.name,
    status: node.status,
    pools: node.pools,
    pid: Number.isFinite(body.pid) ? Math.floor(body.pid) : 0,
    hostname: body.hostname.slice(0, 128),
    platform: body.platform.slice(0, 32),
    arch: typeof body.arch === "string" ? body.arch.slice(0, 32) : undefined,
    cpuCount: Number.isFinite(body.cpuCount) ? Math.floor(body.cpuCount) : undefined,
    lastIp: clientIp,
    concurrency: Math.floor(body.concurrency),
    startedAt: Number.isFinite(body.startedAt) ? body.startedAt : nowMs,
    lastHeartbeat: nowMs,
    processed: Number.isFinite(body.processed) ? Math.max(0, Math.floor(body.processed)) : 0,
    activeJobs,
    judgeApi: typeof body.judgeApi === "string" ? body.judgeApi.slice(0, 128) : "local",
    goJudgeOnline: body.toolchain?.goJudgeOnline === true,
    goJudgeVersion: body.toolchain?.goJudgeVersion?.slice(0, 64),
    toolchainHash: typeof body.toolchainHash === "string" ? body.toolchainHash.slice(0, 64) : undefined,
    toolchainInfo: body.toolchain,
    cacheBytes: Number.isFinite(body.cacheBytes) ? Math.max(0, Math.floor(body.cacheBytes!)) : undefined,
  });

  // Throttle PostgreSQL writes to at most once every 20s per node unless static fields changed.
  const lastDbHeartbeat = node.lastHeartbeatAt?.getTime() ?? 0;
  const goJudgeVersion = body.toolchain?.goJudgeVersion?.slice(0, 64) ?? null;
  const toolchainHash = typeof body.toolchainHash === "string" ? body.toolchainHash.slice(0, 64) : null;
  const metadataChanged =
    node.hostname !== body.hostname ||
    node.arch !== (body.arch ?? null) ||
    node.concurrency !== Math.floor(body.concurrency) ||
    node.goJudgeVersion !== goJudgeVersion ||
    node.toolchainHash !== toolchainHash ||
    (clientIp && node.lastIp !== clientIp);

  if (metadataChanged || nowMs - lastDbHeartbeat >= DB_METADATA_REFRESH_MS) {
    await prisma.judgeNode
      .update({
        where: { id: node.id },
        data: {
          hostname: body.hostname.slice(0, 128),
          platform: body.platform.slice(0, 32),
          arch: typeof body.arch === "string" ? body.arch.slice(0, 32) : null,
          cpuCount: Number.isFinite(body.cpuCount) ? Math.floor(body.cpuCount) : null,
          concurrency: Math.floor(body.concurrency),
          lastIp: clientIp ?? null,
          goJudgeVersion,
          toolchainHash,
          toolchainInfo: body.toolchain
            ? (JSON.parse(JSON.stringify(body.toolchain)) as Prisma.InputJsonObject)
            : Prisma.DbNull,
          lastHeartbeatAt: new Date(nowMs),
        },
      })
      .catch((err) => console.warn("[JudgeHeartbeat] Failed to refresh node metadata:", err));
  }

  const response: JudgeHeartbeatResponse = {
    nodeId: node.id,
    name: node.name,
    status: node.status,
    pools: node.pools,
    serverTime: nowMs,
  };
  return NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
}
