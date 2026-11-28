import { NextResponse } from "next/server";
import { authenticateJudgeNode } from "@/lib/judge-auth";
import { defaultProblemBundleStore, isValidDataVersion } from "@/lib/problem-bundle-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ problemId: string }> },
) {
  const auth = await authenticateJudgeNode(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const { problemId: rawId } = await params;
  const problemId = Number(rawId);
  if (!/^\d+$/.test(rawId) || !Number.isSafeInteger(problemId) || problemId <= 0) {
    return NextResponse.json({ error: "Invalid problemId." }, { status: 400 });
  }

  const url = new URL(request.url);
  const version = url.searchParams.get("version");
  if (!isValidDataVersion(version)) {
    return NextResponse.json({ error: "Invalid or missing version parameter." }, { status: 400 });
  }

  const resolved = await defaultProblemBundleStore.resolveBundle(problemId, version);
  if (!resolved) {
    return NextResponse.json({ error: "Problem data bundle not found for requested version." }, { status: 404 });
  }

  if (resolved.kind === "redirect") {
    return NextResponse.redirect(resolved.url, {
      status: 302,
      headers: {
        "X-Content-SHA256": resolved.sha256,
        "Cache-Control": "no-store",
      },
    });
  }

  return new Response(resolved.createWebStream(), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(resolved.contentLength),
      "X-Content-SHA256": resolved.sha256,
      "Cache-Control": "private, max-age=31536000, immutable",
    },
  });
}
