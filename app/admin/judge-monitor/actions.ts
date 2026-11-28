"use server";

import { revalidatePath } from "next/cache";
import { requireSuperAdmin } from "@/lib/admin-auth";
import { JudgeNodeStatus } from "@/lib/generated/prisma/enums";
import { generateJudgeJoinToken, generateJudgeNodeToken } from "@/lib/judge-auth";
import { normalizePoolNames } from "@/lib/judge-protocol";
import { prisma } from "@/lib/prisma";
import { unregisterJudgeWorker } from "@/lib/worker-registry";

export interface JudgeJoinTokenView {
  id: string;
  name: string;
  pools: string[];
  maxUses: number | null;
  usedCount: number;
  expiresAt: string | null;
  isEnabled: boolean;
  createdAt: string;
}

function validateNodeName(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned || cleaned.length > 64 || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(cleaned)) {
    throw new Error("Node name must be 1-64 characters of letters, numbers, '.', '_' or '-'.");
  }
  return cleaned;
}

function parsePoolsInput(raw: string): string[] {
  return normalizePoolNames(raw.split(","));
}

export async function listJudgeJoinTokens(): Promise<JudgeJoinTokenView[]> {
  await requireSuperAdmin();
  const rows = await prisma.judgeJoinToken.findMany({
    orderBy: { createdAt: "desc" },
  });
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    pools: row.pools,
    maxUses: row.maxUses,
    usedCount: row.usedCount,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    isEnabled: row.isEnabled,
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function createJudgeNode(input: { name: string; pools?: string }) {
  await requireSuperAdmin();
  try {
    const name = validateNodeName(input.name);
    const pools = parsePoolsInput(input.pools || "default");
    const credentials = generateJudgeNodeToken();

    const node = await prisma.judgeNode.create({
      data: {
        name,
        tokenHash: credentials.tokenHash,
        tokenPrefix: credentials.tokenPrefix,
        status: JudgeNodeStatus.ENABLED,
        pools,
      },
    });

    revalidatePath("/admin/judge-monitor");
    revalidatePath("/admin");
    return {
      success: true,
      node: { id: node.id, name: node.name, pools: node.pools, status: node.status },
      token: credentials.token,
    };
  } catch (error) {
    const err = error as { code?: string; message?: string };
    if (err?.code === "P2002") {
      return { error: "A judge node with this name already exists." };
    }
    return { error: err?.message || "Failed to create judge node." };
  }
}

export async function setJudgeNodeStatus(nodeId: string, status: JudgeNodeStatus) {
  await requireSuperAdmin();
  if (!Object.values(JudgeNodeStatus).includes(status)) {
    return { error: "Invalid node status." };
  }
  try {
    await prisma.judgeNode.update({
      where: { id: nodeId },
      data: { status },
    });
    if (status === JudgeNodeStatus.DISABLED) {
      await unregisterJudgeWorker(nodeId).catch(() => {});
    }
    revalidatePath("/admin/judge-monitor");
    revalidatePath("/admin");
    return { success: true };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Failed to update judge node status." };
  }
}

export async function updateJudgeNodePools(nodeId: string, poolsInput: string) {
  await requireSuperAdmin();
  try {
    const pools = parsePoolsInput(poolsInput);
    await prisma.judgeNode.update({
      where: { id: nodeId },
      data: { pools },
    });
    revalidatePath("/admin/judge-monitor");
    return { success: true, pools };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Failed to update judge pools." };
  }
}

export async function rotateJudgeNodeToken(nodeId: string) {
  await requireSuperAdmin();
  try {
    const credentials = generateJudgeNodeToken();
    const node = await prisma.judgeNode.update({
      where: { id: nodeId },
      data: {
        tokenHash: credentials.tokenHash,
        tokenPrefix: credentials.tokenPrefix,
      },
      select: { id: true, name: true, pools: true },
    });
    await unregisterJudgeWorker(nodeId).catch(() => {});
    revalidatePath("/admin/judge-monitor");
    return { success: true, node, token: credentials.token };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Failed to rotate node token." };
  }
}

export async function deleteJudgeNode(nodeId: string) {
  await requireSuperAdmin();
  try {
    await prisma.judgeNode.delete({ where: { id: nodeId } });
    await unregisterJudgeWorker(nodeId).catch(() => {});
    revalidatePath("/admin/judge-monitor");
    revalidatePath("/admin");
    return { success: true };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Failed to delete judge node." };
  }
}

export async function createJudgeJoinToken(input: {
  name: string;
  pools?: string;
  maxUses?: number | null;
  expiresInHours?: number | null;
}) {
  await requireSuperAdmin();
  try {
    const name = input.name.trim();
    if (!name || name.length > 64) {
      throw new Error("Join token name must be 1-64 characters.");
    }
    const pools = parsePoolsInput(input.pools || "default");
    const maxUses =
      input.maxUses !== undefined && input.maxUses !== null && Number.isFinite(input.maxUses) && input.maxUses > 0
        ? Math.floor(input.maxUses)
        : null;
    const expiresAt =
      input.expiresInHours !== undefined &&
      input.expiresInHours !== null &&
      Number.isFinite(input.expiresInHours) &&
      input.expiresInHours > 0
        ? new Date(Date.now() + input.expiresInHours * 3600 * 1000)
        : null;

    const generated = generateJudgeJoinToken();
    const created = await prisma.judgeJoinToken.create({
      data: {
        name,
        tokenHash: generated.tokenHash,
        pools,
        maxUses,
        expiresAt,
      },
    });

    revalidatePath("/admin/judge-monitor");
    return {
      success: true,
      joinToken: {
        id: created.id,
        name: created.name,
        pools: created.pools,
        maxUses: created.maxUses,
        usedCount: created.usedCount,
        expiresAt: created.expiresAt ? created.expiresAt.toISOString() : null,
        isEnabled: created.isEnabled,
        createdAt: created.createdAt.toISOString(),
      } satisfies JudgeJoinTokenView,
      token: generated.token,
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Failed to create join token." };
  }
}

export async function toggleJudgeJoinToken(id: string, isEnabled: boolean) {
  await requireSuperAdmin();
  try {
    await prisma.judgeJoinToken.update({
      where: { id },
      data: { isEnabled },
    });
    revalidatePath("/admin/judge-monitor");
    return { success: true };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Failed to update join token." };
  }
}

export async function deleteJudgeJoinToken(id: string) {
  await requireSuperAdmin();
  try {
    await prisma.judgeJoinToken.delete({ where: { id } });
    revalidatePath("/admin/judge-monitor");
    return { success: true };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Failed to delete join token." };
  }
}
