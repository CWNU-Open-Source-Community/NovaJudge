import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getVerifiedGlobalUser, verifyAuth } from "./lib/auth";
import { prisma } from "./lib/prisma";
import { proctoringAccessAllowed, PROCTORING_HEADER, PROCTORING_REQUIRED } from "./lib/proctoring-access";

export async function proxy(req: NextRequest) {
  const path = req.nextUrl.pathname;
  // Remote judge nodes authenticate with Bearer njj_/njjoin_ tokens inside /api/judge/* routes.
  if (path.startsWith("/api/judge/")) {
    return NextResponse.next();
  }
  const bearerToken = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  const globalToken = req.cookies.get("auth_token")?.value;
  const globalUser = globalToken ? await getVerifiedGlobalUser(globalToken) : null;
  // Match the identity used by the route: CLI endpoints use Bearer tokens,
  // while browser routes prefer a verified global session over contest cookies.
  const userToken = path.startsWith("/api/cli/")
    ? bearerToken
    : globalUser ? undefined : req.cookies.get("user_token")?.value;
  // Device tokens are checked against their monitored login inside the CLI API.
  if (userToken && !userToken.startsWith("njcli_") && !["/api/auth/login", "/api/auth/logout", "/api/auth/external/password-login"].includes(path)) {
    let payload;
    try { payload = await verifyAuth(userToken); } catch { /* Existing route authentication handles invalid tokens. */ }
    if (payload?.contestId && !payload.isGlobalAdmin) {
      const user = await prisma.user.findUnique({ where: { id: payload.userId }, select: { proctoringKeyHash: true } });
      if (user && !proctoringAccessAllowed(user.proctoringKeyHash, payload, req.headers.get(PROCTORING_HEADER))) {
        const headers = { "Cache-Control": "no-store" };
        if (path.startsWith("/api/")) return NextResponse.json({ error: PROCTORING_REQUIRED, code: "PROCTORING_CLIENT_REQUIRED" }, { status: 403, headers });
        return new NextResponse(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>请使用监考客户端</title><body><h1>${PROCTORING_REQUIRED}</h1></body></html>`, { status: 403, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
      }
    }
  }

  // 1. 拦截 /admin 开头的所有路由
  if (path.startsWith("/admin")) {
    const token = req.cookies.get("auth_token")?.value;

    if (!token) {
      // 没登录 -> 踢回首页 (或者弹窗登录)
      return NextResponse.redirect(new URL("/", req.url));
    }

    try {
      // 验证 Token 内容
      const user = await verifyAuth(token);

      // 2. 关键：检查是否是 Global Admin
      if (!user.isGlobalAdmin) {
        // 是普通选手，想偷看后台 -> 403 Forbidden
        return NextResponse.rewrite(new URL("/403", req.url));
      }

      // 验证通过，放行
      return NextResponse.next();
    } catch (err) {
      // Token 无效
      console.log(err);
      return NextResponse.redirect(new URL("/", req.url));
    }
  }

  return NextResponse.next();
}

// 配置匹配路径
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|monaco/).*)"],
};
