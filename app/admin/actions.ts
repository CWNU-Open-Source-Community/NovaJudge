"use server";

import { requireSuperAdmin } from "@/lib/admin-auth";
import { prisma } from "@/lib/prisma";
import os from "os";
import { LANGUAGES } from "@/lib/judge-protocol";
import { getJudgeClusterOverview } from "@/lib/worker-registry";

// 获取支持的语言列表
export async function getSupportedLanguages() {
  return LANGUAGES;
}

// 获取当前评测机集群与队列总览（含已注册节点、在线心跳、工具链一致性）
export async function getJudgeWorkersOverview() {
  await requireSuperAdmin();
  return getJudgeClusterOverview();
}

// 汇总各在线评测节点上报的本地 go-judge 沙箱状态（Web 不再直连 GO_JUDGE_API）
async function getJudgeClusterHealth() {
  try {
    const overview = await getJudgeClusterOverview();
    const onlineNodes = overview.nodes.filter((n) => n.online);
    const sandboxOnlineNodes = onlineNodes.filter((n) => n.goJudgeOnline);
    const versions = [
      ...new Set(
        sandboxOnlineNodes
          .map((n) => n.goJudgeVersion)
          .filter((v): v is string => !!v && v !== "N/A"),
      ),
    ];

    return {
      status: sandboxOnlineNodes.length > 0 ? "online" : "offline",
      version: versions.length === 1 ? versions[0] : versions.length > 1 ? versions.join(" / ") : "N/A",
      onlineNodes: onlineNodes.length,
      sandboxOnlineNodes: sandboxOnlineNodes.length,
      totalNodes: overview.nodes.length,
      toolchainMismatch: overview.toolchainMismatch,
    };
  } catch (e) {
    console.error("Judge cluster health check failed:", e);
    return {
      status: "offline",
      version: "N/A",
      onlineNodes: 0,
      sandboxOnlineNodes: 0,
      totalNodes: 0,
      toolchainMismatch: false,
    };
  }
}

// 获取系统统计信息
export async function getSystemStats() {
  await requireSuperAdmin();
  const [contestCount, problemCount, submissionCount, userCount, judgeStatus] =
    await Promise.all([
      prisma.contest.count(),
      prisma.problem.count(),
      prisma.submission.count(),
      prisma.globalUser.count(),
      getJudgeClusterHealth(),
    ]);

  const cpus = os.cpus();
  const loadAvg = os.loadavg();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();

  return {
    counts: {
      contests: contestCount,
      problems: problemCount,
      submissions: submissionCount,
      users: userCount,
    },
    judge: judgeStatus,
    system: {
      cpuModel: cpus[0]?.model || "Unknown CPU",
      cpuCount: cpus.length,
      loadAvg: loadAvg,
      platform: os.platform(),
      memory: {
        total: totalMem,
        free: freeMem,
        used: totalMem - freeMem,
      },
      uptime: os.uptime(),
    },
  };
}
