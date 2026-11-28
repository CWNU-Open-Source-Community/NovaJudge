"use server";

import { requireSuperAdmin } from "@/lib/admin-auth";
import { enforceSubmissionRateLimit } from "@/lib/contest-submission";
import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { Verdict } from "@/lib/generated/prisma/enums";
import { enqueueJudge } from "@/lib/queue";
import { runRemoteSampleDebug } from "@/lib/judge-debug";
import type { ProblemSample } from "@/lib/problem-samples";

export async function adminSubmit(
  problemId: number,
  code: string,
  language: string
) {
  try {
    // 1. 身份验证 (确保是 Admin)
    const payload = await requireSuperAdmin();

    // 2. 查找 Admin 的数据库 ID
    // 注意：Token 里存的是 userId，对于 Admin 来说就是 global_users 表的 ID
    const adminId = payload.userId;
    await enforceSubmissionRateLimit({ type: "global", globalUserId: adminId });

    // 3. 创建提交记录
    const submission = await prisma.submission.create({
      data: {
        displayId: -1,
        globalUserId: adminId, // 关联到 Admin
        problemId: problemId,
        language: language,
        code: code,
        codeLength: code.length,
        verdict: Verdict.PENDING, // 待评测
      },
    });

    try {
      await enqueueJudge(submission.id);
    } catch (error) {
      await prisma.submission.update({
        where: { id: submission.id },
        data: {
          verdict: Verdict.SYSTEM_ERROR,
          errorMessage:
            error instanceof Error
              ? error.message
              : "Judge queue unavailable.",
        },
      });
      throw error;
    }

    revalidatePath(`/admin/submissions`);
    return { success: true, submissionId: submission.id };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    return { error: e.message || "Failed to submit" };
  }
}

export async function debugAllSamples(
  problemId: number,
  code: string,
  language: string,
) {
  try {
    await requireSuperAdmin();

    const problem = await prisma.problem.findUnique({
      where: { id: problemId },
      select: {
        id: true,
        type: true,
        defaultTimeLimit: true,
        defaultMemoryLimit: true,
        judgeConfig: true,
        samples: true,
        dataVersion: true,
      },
    });

    if (!problem) {
      return { error: "Problem not found" };
    }

    const result = await runRemoteSampleDebug(
      {
        ...problem,
        samples: problem.samples as ProblemSample[],
      },
      code,
      language,
    );

    return { success: true, data: result };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    return { error: e.message || "Failed to debug samples" };
  }
}

export async function getProblemDetail(id: number) {
  await requireSuperAdmin();
  return await prisma.problem.findUnique({ where: { id } });
}
