import { NextResponse } from "next/server";
import { getCurrentSuper, type UserJwtPayload } from "@/lib/auth";
import { getJudgeClusterOverview } from "@/lib/worker-registry";

// 获取当前评测机集群（在线心跳 + 已注册节点 + 队列统计）
export async function GET() {
  const admin = await getCurrentSuper();
  if (!admin || !(admin as UserJwtPayload).isGlobalAdmin) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  return NextResponse.json(await getJudgeClusterOverview());
}
