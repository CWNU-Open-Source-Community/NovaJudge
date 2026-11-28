import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { JudgeNodeStatus, Prisma } from "@/lib/generated/prisma/client";
import {
  authenticateJudgeJoinToken,
  generateJudgeNodeToken,
} from "@/lib/judge-auth";
import {
  normalizePoolNames,
  type JudgeRegisterRequest,
  type JudgeRegisterResponse,
} from "@/lib/judge-protocol";
import { prisma } from "@/lib/prisma";
import { getPrimaryClientIp } from "@/lib/request-ip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function sanitizeNodeName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `judge-${randomBytes(3).toString("hex")}`;
}

export async function POST(request: Request) {
  const auth = await authenticateJudgeJoinToken(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  const { joinToken } = auth;

  let body: JudgeRegisterRequest;
  try {
    body = (await request.json()) as JudgeRegisterRequest;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  if (!body || typeof body.hostname !== "string" || !body.hostname.trim()) {
    return NextResponse.json({ error: "hostname is required." }, { status: 400 });
  }

  const baseName = sanitizeNodeName(body.name || body.hostname);
  const pools = normalizePoolNames(joinToken.pools);
  const clientIp = getPrimaryClientIp(request.headers);
  const credentials = generateJudgeNodeToken();

  try {
    const created = await prisma.$transaction(async (tx) => {
      // Atomically consume a join-token slot respecting maxUses and expiry.
      const now = new Date();
      const consumed = await tx.judgeJoinToken.updateMany({
        where: {
          id: joinToken.id,
          isEnabled: true,
          AND: [
            { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
            ...(joinToken.maxUses !== null ? [{ usedCount: { lt: joinToken.maxUses } }] : []),
          ],
        },
        data: { usedCount: { increment: 1 } },
      });

      if (consumed.count !== 1) {
        return null;
      }

      const existingSameName = await tx.judgeNode.findUnique({
        where: { name: baseName },
        select: { id: true },
      });
      const finalName = existingSameName
        ? `${baseName.slice(0, 40)}-${randomBytes(3).toString("hex")}`
        : baseName;

      return tx.judgeNode.create({
        data: {
          name: finalName,
          tokenHash: credentials.tokenHash,
          tokenPrefix: credentials.tokenPrefix,
          status: JudgeNodeStatus.ENABLED,
          pools,
          hostname: body.hostname.trim().slice(0, 128),
          platform: typeof body.platform === "string" ? body.platform.slice(0, 32) : null,
          arch: typeof body.arch === "string" ? body.arch.slice(0, 32) : null,
          cpuCount: Number.isInteger(body.cpuCount) && body.cpuCount > 0 ? body.cpuCount : null,
          concurrency: Number.isInteger(body.concurrency) && body.concurrency > 0 ? body.concurrency : null,
          lastIp: clientIp,
          goJudgeVersion: body.toolchain?.goJudgeVersion?.slice(0, 64) ?? null,
          toolchainHash: typeof body.toolchainHash === "string" ? body.toolchainHash.slice(0, 64) : null,
          toolchainInfo: body.toolchain
            ? (JSON.parse(JSON.stringify(body.toolchain)) as Prisma.InputJsonObject)
            : Prisma.DbNull,
          lastHeartbeatAt: now,
        },
      });
    });

    if (!created) {
      return NextResponse.json(
        { error: "Judge join token is expired, disabled, or exhausted." },
        { status: 403 },
      );
    }

    const response: JudgeRegisterResponse = {
      nodeId: created.id,
      name: created.name,
      token: credentials.token,
      pools: created.pools,
      status: created.status,
    };
    return NextResponse.json(response, { status: 201 });
  } catch (error) {
    console.error("[JudgeRegister] Failed to register judge node:", error);
    return NextResponse.json({ error: "Failed to register judge node." }, { status: 500 });
  }
}
