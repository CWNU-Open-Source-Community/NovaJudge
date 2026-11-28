import { createHash, randomBytes } from "node:crypto";
import { JudgeNodeStatus, type JudgeJoinToken, type JudgeNode } from "./generated/prisma/client";
import { prisma } from "./prisma";
import {
  DEFAULT_JUDGE_POOL,
  JUDGE_JOIN_TOKEN_PREFIX,
  JUDGE_NODE_TOKEN_PREFIX,
  normalizePoolNames,
} from "./judge-protocol";

export function hashJudgeToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export function generateJudgeNodeToken() {
  const token = `${JUDGE_NODE_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
  return {
    token,
    tokenHash: hashJudgeToken(token),
    tokenPrefix: token.slice(0, 12),
  };
}

export function generateJudgeJoinToken() {
  const token = `${JUDGE_JOIN_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
  return {
    token,
    tokenHash: hashJudgeToken(token),
  };
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

export type JudgeNodeAuthResult =
  | { ok: true; node: JudgeNode }
  | { ok: false; status: number; error: string };

export async function authenticateJudgeNode(request: Request): Promise<JudgeNodeAuthResult> {
  const token = extractBearerToken(request);
  if (!token || !token.startsWith(JUDGE_NODE_TOKEN_PREFIX)) {
    return { ok: false, status: 401, error: "Missing or invalid judge node token." };
  }

  const tokenHash = hashJudgeToken(token);
  const node = await prisma.judgeNode.findUnique({ where: { tokenHash } });
  if (!node) {
    return { ok: false, status: 401, error: "Unknown judge node token." };
  }
  if (node.status === JudgeNodeStatus.DISABLED) {
    return { ok: false, status: 403, error: "Judge node is disabled." };
  }

  return { ok: true, node };
}

export type JudgeJoinAuthResult =
  | { ok: true; joinToken: JudgeJoinToken }
  | { ok: false; status: number; error: string };

export async function authenticateJudgeJoinToken(request: Request): Promise<JudgeJoinAuthResult> {
  const token = extractBearerToken(request);
  if (!token || !token.startsWith(JUDGE_JOIN_TOKEN_PREFIX)) {
    return { ok: false, status: 401, error: "Missing or invalid judge join token." };
  }

  const tokenHash = hashJudgeToken(token);
  const joinToken = await prisma.judgeJoinToken.findUnique({ where: { tokenHash } });
  if (!joinToken || !joinToken.isEnabled) {
    return { ok: false, status: 401, error: "Judge join token is invalid or disabled." };
  }
  if (joinToken.expiresAt && joinToken.expiresAt.getTime() <= Date.now()) {
    return { ok: false, status: 401, error: "Judge join token has expired." };
  }
  if (joinToken.maxUses !== null && joinToken.usedCount >= joinToken.maxUses) {
    return { ok: false, status: 403, error: "Judge join token has reached its maximum uses." };
  }

  return { ok: true, joinToken };
}

/**
 * Optional local-dev / CI helper: if JUDGE_BOOTSTRAP_TOKEN is explicitly provided in .env,
 * ensure a matching "local-dev" judge node exists so single-machine setups work seamlessly.
 */
export async function ensureBootstrapJudgeNode(): Promise<void> {
  const raw = process.env.JUDGE_BOOTSTRAP_TOKEN?.trim();
  if (!raw) return;
  if (!raw.startsWith(JUDGE_NODE_TOKEN_PREFIX) || raw.length < 24) {
    console.warn(
      `⚠️ [Bootstrap] Ignoring JUDGE_BOOTSTRAP_TOKEN: must start with "${JUDGE_NODE_TOKEN_PREFIX}" and be at least 24 characters.`,
    );
    return;
  }

  const tokenHash = hashJudgeToken(raw);
  const tokenPrefix = raw.slice(0, 12);
  const name = process.env.JUDGE_BOOTSTRAP_NAME?.trim() || "local-dev";
  const pools = normalizePoolNames(
    (process.env.JUDGE_BOOTSTRAP_POOLS || DEFAULT_JUDGE_POOL).split(","),
  );

  try {
    const existingByToken = await prisma.judgeNode.findUnique({ where: { tokenHash } });
    if (existingByToken) return;

    await prisma.judgeNode.upsert({
      where: { name },
      create: {
        name,
        tokenHash,
        tokenPrefix,
        status: JudgeNodeStatus.ENABLED,
        pools,
      },
      update: {
        tokenHash,
        tokenPrefix,
        pools,
      },
    });
    console.log(`✅ [Bootstrap] Judge node "${name}" synchronized from JUDGE_BOOTSTRAP_TOKEN.`);
  } catch (error) {
    const err = error as { code?: string };
    if (err?.code === "P2021") return;
    console.error("❌ [Bootstrap] Failed to synchronize JUDGE_BOOTSTRAP_TOKEN:", error);
  }
}
