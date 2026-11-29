"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  ArrowPathIcon,
  ClipboardDocumentIcon,
  ExclamationTriangleIcon,
  KeyIcon,
  PauseCircleIcon,
  PlayCircleIcon,
  PlusIcon,
  PowerIcon,
  ServerIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { useAdminLocale } from "@/components/admin/useAdminLocale";
import ConfirmModal from "@/components/admin/ConfirmModal";
import { getVerdictLabel } from "@/lib/dictionaries";
import type { JudgeClusterOverview, RegisteredJudgeNodeView } from "@/lib/worker-registry";
import {
  createJudgeJoinToken,
  createJudgeNode,
  deleteJudgeJoinToken,
  deleteJudgeNode,
  rotateJudgeNodeToken,
  setJudgeNodeStatus,
  toggleJudgeJoinToken,
  type JudgeJoinTokenView,
} from "./actions";

interface IssuedSecret {
  kind: "node" | "join";
  label: string;
  pools: string[];
  token: string;
}

function formatDuration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

function formatBytes(bytes: number | null) {
  if (bytes === null || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** idx).toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below.
    }
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export default function JudgeNodeManager({
  initialCluster,
  initialJoinTokens,
  controlPlaneUrl,
}: {
  initialCluster: JudgeClusterOverview;
  initialJoinTokens: JudgeJoinTokenView[];
  controlPlaneUrl: string;
}) {
  const { t, locale } = useAdminLocale();
  const [cluster, setCluster] = useState<JudgeClusterOverview>(initialCluster);
  const [joinTokens, setJoinTokens] = useState<JudgeJoinTokenView[]>(initialJoinTokens);
  const [now, setNow] = useState<number | null>(null);
  const [baseUrl, setBaseUrl] = useState(controlPlaneUrl);

  const [createTab, setCreateTab] = useState<"node" | "join">("node");
  const [nodeName, setNodeName] = useState("");
  const [nodePools, setNodePools] = useState("default");
  const [joinName, setJoinName] = useState("");
  const [joinPools, setJoinPools] = useState("default");
  const [joinMaxUses, setJoinMaxUses] = useState("");
  const [joinExpiresHours, setJoinExpiresHours] = useState("24");
  const [submitting, setSubmitting] = useState(false);

  const [issuedSecret, setIssuedSecret] = useState<IssuedSecret | null>(null);
  const [snippetTab, setSnippetTab] = useState<"docker-unix" | "cli" | "docker-ps" | "env">("docker-unix");
  const [deletingNode, setDeletingNode] = useState<RegisteredJudgeNodeView | null>(null);
  const [rotatingNode, setRotatingNode] = useState<RegisteredJudgeNodeView | null>(null);
  const [deletingJoinId, setDeletingJoinId] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;

    async function refresh() {
      try {
        const res = await fetch("/api/admin/judge-workers", { cache: "no-store" });
        if (!res.ok) return;
        const json = (await res.json()) as JudgeClusterOverview;
        if (!stopped) setCluster(json);
      } catch {
        // Keep last snapshot on network blip.
      }
    }

    const pollTimer = setInterval(refresh, 5000);
    const clockTimer = setInterval(() => setNow(Date.now()), 1000);
    if (!controlPlaneUrl && typeof window !== "undefined") {
      setBaseUrl(window.location.origin);
    }

    return () => {
      stopped = true;
      clearInterval(pollTimer);
      clearInterval(clockTimer);
    };
  }, [controlPlaneUrl]);

  const effectiveUrl = baseUrl || "https://oj.example.com";

  const refreshNow = async () => {
    try {
      const res = await fetch("/api/admin/judge-workers", { cache: "no-store" });
      if (res.ok) setCluster((await res.json()) as JudgeClusterOverview);
    } catch {
      // ignore
    }
  };

  const handleCopy = async (text: string) => {
    const ok = await copyText(text);
    if (ok) toast.success(t("Copied to clipboard", "已复制到剪贴板"));
    else toast.error(t("Failed to copy", "复制失败"));
  };

  const handleCreateNode = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const res = await createJudgeNode({ name: nodeName, pools: nodePools });
      if (res.error || !res.token || !res.node) {
        toast.error(res.error || t("Failed to create node", "创建节点失败"));
        return;
      }
      setIssuedSecret({
        kind: "node",
        label: res.node.name,
        pools: res.node.pools,
        token: res.token,
      });
      setNodeName("");
      toast.success(t("Judge node created", "评测机节点已创建"));
      await refreshNow();
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreateJoinToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const res = await createJudgeJoinToken({
        name: joinName,
        pools: joinPools,
        maxUses: joinMaxUses.trim() ? Number(joinMaxUses) : null,
        expiresInHours: joinExpiresHours.trim() ? Number(joinExpiresHours) : null,
      });
      if (res.error || !res.token || !res.joinToken) {
        toast.error(res.error || t("Failed to create join token", "创建接入令牌失败"));
        return;
      }
      setJoinTokens((prev) => [res.joinToken!, ...prev]);
      setIssuedSecret({
        kind: "join",
        label: res.joinToken.name,
        pools: res.joinToken.pools,
        token: res.token,
      });
      setJoinName("");
      toast.success(t("Cluster join token created", "批量接入令牌已创建"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleStatusChange = async (node: RegisteredJudgeNodeView, nextStatus: "ENABLED" | "DRAINING" | "DISABLED") => {
    const res = await setJudgeNodeStatus(node.id, nextStatus);
    if (res.error) {
      toast.error(res.error);
      return;
    }
    toast.success(
      nextStatus === "ENABLED"
        ? t(`Enabled ${node.name}`, `已恢复节点 ${node.name} 接单`)
        : nextStatus === "DRAINING"
          ? t(`Draining ${node.name}`, `节点 ${node.name} 已进入排水维护模式`)
          : t(`Disabled ${node.name}`, `已停用节点 ${node.name}`),
    );
    await refreshNow();
  };

  const handleConfirmRotate = async () => {
    if (!rotatingNode) return;
    const res = await rotateJudgeNodeToken(rotatingNode.id);
    setRotatingNode(null);
    if (res.error || !res.token || !res.node) {
      toast.error(res.error || t("Failed to rotate token", "重置令牌失败"));
      return;
    }
    setIssuedSecret({
      kind: "node",
      label: res.node.name,
      pools: res.node.pools,
      token: res.token,
    });
    toast.success(t("Node token rotated", "节点令牌已重签"));
    await refreshNow();
  };

  const handleConfirmDeleteNode = async () => {
    if (!deletingNode) return;
    const res = await deleteJudgeNode(deletingNode.id);
    setDeletingNode(null);
    if (res.error) {
      toast.error(res.error);
      return;
    }
    toast.success(t("Judge node deleted", "评测机节点已删除"));
    await refreshNow();
  };

  const handleToggleJoin = async (item: JudgeJoinTokenView) => {
    const res = await toggleJudgeJoinToken(item.id, !item.isEnabled);
    if (res.error) {
      toast.error(res.error);
      return;
    }
    setJoinTokens((prev) =>
      prev.map((row) => (row.id === item.id ? { ...row, isEnabled: !item.isEnabled } : row)),
    );
  };

  const handleConfirmDeleteJoin = async () => {
    if (!deletingJoinId) return;
    const res = await deleteJudgeJoinToken(deletingJoinId);
    setDeletingJoinId(null);
    if (res.error) {
      toast.error(res.error);
      return;
    }
    setJoinTokens((prev) => prev.filter((row) => row.id !== deletingJoinId));
    toast.success(t("Join token revoked", "接入令牌已撤销"));
  };

  const buildLaunchSnippet = (secret: IssuedSecret, tab: "docker-unix" | "cli" | "docker-ps" | "env") => {
    const poolsCsv = secret.pools.join(",");
    const envVar = secret.kind === "node" ? "JUDGE_TOKEN" : "JUDGE_JOIN_TOKEN";
    const cliFlag = secret.kind === "node" ? "--token" : "--join-token";
    const normalizedUrl = effectiveUrl.trim().replace(/\/+$/, "") || "http://127.0.0.1:3001";

    if (tab === "docker-unix") {
      return `CONTROL_PLANE_URL="${normalizedUrl}" ${envVar}="${secret.token}" JUDGE_POOLS="${poolsCsv}" JUDGE_CONCURRENCY=4 docker compose -f judge/docker-compose.yml up -d --build`;
    }
    if (tab === "cli") {
      return `node judge/dist/cli.js --url "${normalizedUrl}" ${cliFlag} "${secret.token}" --pools "${poolsCsv}" --concurrency 4`;
    }
    if (tab === "docker-ps") {
      return `$env:CONTROL_PLANE_URL="${normalizedUrl}"; $env:${envVar}="${secret.token}"; $env:JUDGE_POOLS="${poolsCsv}"; $env:JUDGE_CONCURRENCY="4"; docker compose -f judge/docker-compose.yml up -d --build`;
    }
    return `# 保存为 judge/.env 后执行：docker compose --env-file judge/.env -f judge/docker-compose.yml up -d --build\nCONTROL_PLANE_URL="${normalizedUrl}"\n${envVar}="${secret.token}"\nJUDGE_POOLS="${poolsCsv}"\nJUDGE_CONCURRENCY=4\nGO_JUDGE_API="http://127.0.0.1:5050"`;
  };

  const onlineCount = cluster.nodes.filter((n) => n.online).length;

  return (
    <div className="space-y-5">
      <ConfirmModal
        isOpen={!!deletingNode}
        title={t("Delete judge node", "删除评测机节点")}
        message={t(
          `Delete "${deletingNode?.name}"? Its token will immediately stop working.`,
          `确认删除节点「${deletingNode?.name}」？删除后该节点令牌将立即失效。`,
        )}
        confirmText={t("Delete", "删除")}
        cancelText={t("Cancel", "取消")}
        onConfirm={handleConfirmDeleteNode}
        onCancel={() => setDeletingNode(null)}
        isDestructive
      />

      <ConfirmModal
        isOpen={!!rotatingNode}
        title={t("Rotate node token", "重签节点令牌")}
        message={t(
          `Generate a new token for "${rotatingNode?.name}"? The previous token will be invalidated immediately.`,
          `为节点「${rotatingNode?.name}」重新生成令牌？旧令牌将立即失效。`,
        )}
        confirmText={t("Rotate token", "确认重签")}
        cancelText={t("Cancel", "取消")}
        onConfirm={handleConfirmRotate}
        onCancel={() => setRotatingNode(null)}
        isDestructive
      />

      <ConfirmModal
        isOpen={!!deletingJoinId}
        title={t("Revoke join token", "撤销集群接入令牌")}
        message={t(
          "Revoke this join token? Already registered judge nodes will keep working, but new machines cannot register with it.",
          "确认撤销该批量接入令牌？已经注册成功的评测机不受影响，但新机器将无法再用它注册。",
        )}
        confirmText={t("Revoke", "撤销")}
        cancelText={t("Cancel", "取消")}
        onConfirm={handleConfirmDeleteJoin}
        onCancel={() => setDeletingJoinId(null)}
        isDestructive
      />

      {cluster.toolchainMismatch && (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"
        >
          <ExclamationTriangleIcon className="mt-0.5 size-5 shrink-0 text-amber-600" aria-hidden="true" />
          <div>
            <p className="font-semibold">
              {t("Toolchain version mismatch across online judge nodes", "检测到在线评测机工具链版本不一致")}
            </p>
            <p className="mt-1 text-xs text-amber-800">
              {t(
                "Online judge nodes report different architectures, go-judge versions, or compiler versions. Formal contests should use a unified Docker image tag or isolate heterogeneous nodes into separate judge pools.",
                "不同在线评测机上报了不一致的 CPU 架构、go-judge 或编译器版本。正式赛请确保同一评测池使用相同版本沙箱镜像，或通过评测池标签隔离不同机型。",
              )}
            </p>
          </div>
        </div>
      )}

      {/* 添加评测机 / 生成接入令牌 */}
      <section className="admin-card p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-gray-900">
              <PlusIcon className="size-5 text-gray-500" aria-hidden="true" />
              {t("Connect a judge node", "接入新评测机")}
            </h2>
            <p className="mt-0.5 text-xs text-gray-600">
              {t(
                "Judge nodes connect outbound over HTTPS — no database, Redis, or inbound ports required.",
                "评测机仅需出站 HTTPS 连接控制面，无需暴露数据库、Redis 或评测机入站端口；支持本地手动、云端 ECS 与机房批量部署。",
              )}
            </p>
          </div>
          <div className="inline-flex rounded-lg border border-gray-200 bg-gray-100 p-0.5 text-xs font-medium">
            <button
              type="button"
              onClick={() => setCreateTab("node")}
              className={`cursor-pointer rounded-md px-3 py-1.5 transition-colors ${
                createTab === "node" ? "bg-white text-gray-900 shadow-xs" : "text-gray-600 hover:text-gray-900"
              }`}
            >
              {t("Dedicated Node (DOMjudge style)", "专属节点令牌")}
            </button>
            <button
              type="button"
              onClick={() => setCreateTab("join")}
              className={`cursor-pointer rounded-md px-3 py-1.5 transition-colors ${
                createTab === "join" ? "bg-white text-gray-900 shadow-xs" : "text-gray-600 hover:text-gray-900"
              }`}
            >
              {t("Cluster Join Token (Hydro style)", "机房批量接入令牌")}
            </button>
          </div>
        </div>

        {createTab === "node" ? (
          <form onSubmit={handleCreateNode} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-700">
                {t("Node name", "节点名称")}
              </span>
              <input
                type="text"
                required
                value={nodeName}
                onChange={(e) => setNodeName(e.target.value)}
                placeholder="cloud-ecs-01"
                className="admin-input font-mono text-sm"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-700">
                {t("Judge pools (comma-separated)", "评测池标签（逗号分隔）")}
              </span>
              <input
                type="text"
                value={nodePools}
                onChange={(e) => setNodePools(e.target.value)}
                placeholder="default"
                className="admin-input font-mono text-sm"
              />
            </label>
            <button type="submit" disabled={submitting} className="admin-button admin-button-primary">
              {submitting ? t("Creating…", "创建中…") : t("Create Node & Token", "创建节点并生成令牌")}
            </button>
          </form>
        ) : (
          <form onSubmit={handleCreateJoinToken} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[1.2fr_1fr_0.7fr_0.7fr_auto] sm:items-end">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-700">
                {t("Batch label", "令牌备注")}
              </span>
              <input
                type="text"
                required
                value={joinName}
                onChange={(e) => setJoinName(e.target.value)}
                placeholder={t("Lab Room 302 Batch", "302 机房临时扩容")}
                className="admin-input text-sm"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-700">
                {t("Judge pools", "评测池标签")}
              </span>
              <input
                type="text"
                value={joinPools}
                onChange={(e) => setJoinPools(e.target.value)}
                placeholder="default"
                className="admin-input font-mono text-sm"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-700">
                {t("Max nodes (optional)", "最多接入台数")}
              </span>
              <input
                type="number"
                min={1}
                value={joinMaxUses}
                onChange={(e) => setJoinMaxUses(e.target.value)}
                placeholder={t("Unlimited", "不限")}
                className="admin-input font-mono text-sm"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-700">
                {t("Expires in (hours)", "有效期（小时）")}
              </span>
              <input
                type="number"
                min={1}
                value={joinExpiresHours}
                onChange={(e) => setJoinExpiresHours(e.target.value)}
                placeholder={t("Never", "永久")}
                className="admin-input font-mono text-sm"
              />
            </label>
            <button type="submit" disabled={submitting} className="admin-button admin-button-primary">
              {submitting ? t("Generating…", "生成中…") : t("Generate Join Token", "生成批量令牌")}
            </button>
          </form>
        )}

        {/* 一次性令牌与复制即用启动命令 */}
        {issuedSecret && (
          <div className="mt-4 rounded-xl border border-blue-200 bg-blue-50/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-semibold text-blue-950">
                {issuedSecret.kind === "node"
                  ? t(`One-time token for node "${issuedSecret.label}"`, `节点「${issuedSecret.label}」的一次性令牌`)
                  : t(`One-time cluster join token "${issuedSecret.label}"`, `集群接入令牌「${issuedSecret.label}」（仅展示一次）`)}
              </div>
              <button
                type="button"
                onClick={() => setIssuedSecret(null)}
                className="cursor-pointer text-xs text-blue-700 hover:underline"
              >
                {t("Dismiss", "关闭提示")}
              </button>
            </div>
            <p className="mt-1 text-xs text-blue-800">
              {t(
                "Save this token now — for security, only its SHA-256 hash is stored in the database.",
                "请立即保存此令牌：数据库仅存储 SHA-256 哈希，关闭后无法再次查看明文。",
              )}
            </p>
            <div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-blue-200 bg-white px-3 py-2 font-mono text-xs text-gray-800">
              <span className="break-all">{issuedSecret.token}</span>
              <button
                type="button"
                onClick={() => handleCopy(issuedSecret.token)}
                className="shrink-0 cursor-pointer rounded p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-800"
                title={t("Copy token", "复制令牌")}
              >
                <ClipboardDocumentIcon className="size-4" />
              </button>
            </div>

            <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-blue-950">
                  {t(
                    "Control plane URL (as reachable from the judge server)",
                    "评测机访问控制面的地址（修改后下方命令实时更新）",
                  )}
                </span>
                <input
                  type="text"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="http://192.168.1.100:3001"
                  className="admin-input bg-white font-mono text-xs"
                />
              </label>
              <p className="text-[11px] text-blue-800 sm:pb-2">
                {t(
                  "Intranet IP / Tailscale 100.x / SSH tunnel 127.0.0.1:3001",
                  "内网填 192.168.x.x，Tailscale 填 100.x.x.x，SSH 反向隧道填 http://127.0.0.1:3001",
                )}
              </p>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex flex-wrap rounded-lg border border-blue-200 bg-white p-0.5 text-xs font-medium">
                {(
                  [
                    ["docker-unix", t("Linux Docker Compose (Recommended)", "Linux Docker 一键开（推荐，支持 SSH 隧道 / Tailscale / 内网）")],
                    ["cli", t("Manual CLI (Win / macOS / Linux)", "手动命令行（CMD / PowerShell / Linux 通用）")],
                    ["docker-ps", t("Docker (Windows PowerShell)", "Docker（Windows PowerShell）")],
                    ["env", ".env"],
                  ] as const
                ).map(([tabKey, label]) => (
                  <button
                    key={tabKey}
                    type="button"
                    onClick={() => setSnippetTab(tabKey)}
                    className={`cursor-pointer rounded-md px-2.5 py-1 transition-colors ${
                      snippetTab === tabKey ? "bg-blue-600 text-white" : "text-gray-600 hover:text-gray-900"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => handleCopy(buildLaunchSnippet(issuedSecret, snippetTab))}
                className="admin-button admin-button-small"
              >
                <ClipboardDocumentIcon className="size-3.5" />
                {t("Copy command", "复制启动命令")}
              </button>
            </div>
            {snippetTab === "cli" && (
              <p className="mt-2 text-[11px] text-blue-900">
                {t(
                  "First time on a new machine: run `cd judge && npm ci && npm run build` once before executing the command below.",
                  "新机器首次使用手动命令行前，先执行一次 `cd judge && npm ci && npm run build` 安装并编译轻量评测依赖。",
                )}
              </p>
            )}
            <pre className="mt-2 overflow-x-auto rounded-lg bg-slate-900 p-3 font-mono text-xs text-slate-100">
              {buildLaunchSnippet(issuedSecret, snippetTab)}
            </pre>
          </div>
        )}
      </section>

      {/* 已注册评测机集群 */}
      <section className="admin-card p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-base font-semibold text-gray-900">
            <ServerIcon className="size-5 text-gray-500" aria-hidden="true" />
            {t("Registered Judge Nodes", "评测机节点列表")}
          </h2>
          <span
            className={`rounded px-2 py-1 text-xs font-bold ${
              onlineCount > 0 ? "bg-green-100 text-green-700" : "bg-red-100 text-red-700"
            }`}
          >
            {t(
              `${onlineCount} online / ${cluster.nodes.length} registered`,
              `${onlineCount} 台在线 / 共 ${cluster.nodes.length} 台`,
            )}
          </span>
        </div>

        {cluster.nodes.length === 0 ? (
          <div className="rounded-lg border border-dashed border-gray-200 bg-gray-50 px-4 py-8 text-center text-sm text-gray-600">
            {t(
              "No judge nodes registered yet. Create a dedicated node or join token above to connect cloud, lab, or local judge machines.",
              "暂无已注册的评测机节点。请在上方创建专属节点或生成机房批量接入令牌，即可将云端、机房或本机评测机接入平台。",
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {cluster.nodes.map((node) => {
              const statusBadge =
                node.status === "DISABLED"
                  ? { label: t("Disabled", "已停用"), cls: "bg-gray-200 text-gray-700" }
                  : node.status === "DRAINING"
                    ? { label: t("Draining", "排水维护"), cls: "bg-amber-100 text-amber-800" }
                    : node.online
                      ? { label: t("Online", "在线"), cls: "bg-green-100 text-green-700" }
                      : { label: t("Offline", "离线"), cls: "bg-red-100 text-red-700" };

              return (
                <div
                  key={node.id}
                  className="rounded-lg border border-gray-200 bg-gray-50/70 p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`size-2.5 shrink-0 rounded-full ${
                            node.online && node.status === "ENABLED"
                              ? "bg-green-500"
                              : node.status === "DRAINING"
                                ? "bg-amber-500"
                                : "bg-gray-400"
                          }`}
                          aria-hidden="true"
                        />
                        <span className="font-mono text-sm font-semibold text-gray-900">
                          {node.name}
                        </span>
                        <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${statusBadge.cls}`}>
                          {statusBadge.label}
                        </span>
                        {node.pools.map((pool) => (
                          <span
                            key={pool}
                            className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 font-mono text-[11px] text-blue-700"
                          >
                            pool:{pool}
                          </span>
                        ))}
                        <span className="font-mono text-xs text-gray-400">
                          {node.tokenPrefix}…
                        </span>
                      </div>

                      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-gray-600">
                        {node.hostname && <span>{node.hostname}</span>}
                        {node.lastIp && <span className="font-mono">{node.lastIp}</span>}
                        {node.arch && (
                          <span className="font-mono">
                            {node.platform}/{node.arch}
                            {node.cpuCount ? ` (${node.cpuCount}c)` : ""}
                          </span>
                        )}
                        <span>
                          go-judge:{" "}
                          <b className={node.goJudgeOnline ? "text-green-700" : "text-gray-500"}>
                            {node.goJudgeOnline
                              ? node.goJudgeVersion || "online"
                              : node.online
                                ? t("offline", "离线")
                                : "—"}
                          </b>
                        </span>
                        {node.toolchainInfo?.gxxVersion && (
                          <span className="truncate max-w-64" title={node.toolchainInfo.gxxVersion}>
                            {node.toolchainInfo.gxxVersion}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* 控制按钮 */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {node.status === "ENABLED" ? (
                        <button
                          type="button"
                          onClick={() => handleStatusChange(node, "DRAINING")}
                          className="admin-button admin-button-small"
                          title={t("Stop claiming new jobs while finishing current ones", "暂停接新单，等待当前任务完成")}
                        >
                          <PauseCircleIcon className="size-3.5" />
                          {t("Drain", "暂停接单")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleStatusChange(node, "ENABLED")}
                          className="admin-button admin-button-small"
                        >
                          <PlayCircleIcon className="size-3.5 text-green-600" />
                          {t("Enable", "恢复接单")}
                        </button>
                      )}

                      {node.status !== "DISABLED" && (
                        <button
                          type="button"
                          onClick={() => handleStatusChange(node, "DISABLED")}
                          className="admin-button admin-button-small"
                          title={t("Disable node immediately", "立即停用该节点")}
                        >
                          <PowerIcon className="size-3.5 text-amber-600" />
                          {t("Disable", "停用")}
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => setRotatingNode(node)}
                        className="admin-button admin-button-small"
                        title={t("Rotate token", "重签令牌")}
                      >
                        <KeyIcon className="size-3.5" />
                        {t("Rotate", "重签")}
                      </button>

                      <button
                        type="button"
                        onClick={() => setDeletingNode(node)}
                        className="admin-button admin-button-small text-red-600 hover:bg-red-50"
                        title={t("Delete node", "删除节点")}
                      >
                        <TrashIcon className="size-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* 实时运行指标 */}
                  <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs font-medium">
                    <span className="rounded border border-gray-200 bg-white px-2 py-0.5 text-gray-700">
                      {t("Slots", "槽位")}: {node.activeJobs.length} / {node.concurrency ?? "—"}
                    </span>
                    <span className="rounded border border-gray-200 bg-white px-2 py-0.5 text-gray-700">
                      {t("Processed", "已评")}: {node.processed.toLocaleString(locale)}
                    </span>
                    {node.cacheBytes !== null && (
                      <span className="rounded border border-gray-200 bg-white px-2 py-0.5 text-gray-700">
                        {t("Cache", "缓存")}: {formatBytes(node.cacheBytes)}
                      </span>
                    )}
                    {node.lastHeartbeat && (
                      <span className="rounded border border-gray-200 bg-white px-2 py-0.5 text-gray-600">
                        {t("Heartbeat", "心跳")}:{" "}
                        {now === null
                          ? "—"
                          : t(
                              `${formatDuration(now - node.lastHeartbeat)} ago`,
                              `${formatDuration(now - node.lastHeartbeat)} 前`,
                            )}
                      </span>
                    )}
                    {node.activeJobs.map((job) => (
                      <span
                        key={job.jobId}
                        className="rounded border border-blue-200 bg-blue-100 px-2 py-0.5 font-mono text-blue-700"
                      >
                        {job.kind === "SAMPLE_DEBUG" ? "DEBUG" : getVerdictLabel("JUDGING")}{" "}
                        {job.submissionId.slice(0, 8)}…
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="mt-3 flex items-center gap-1.5 text-xs text-gray-500">
          <ArrowPathIcon className="size-3.5 shrink-0" aria-hidden="true" />
          {t("Refreshes every 5 seconds", "每 5 秒自动刷新节点状态")}
        </div>
      </section>

      {/* 集群批量接入令牌列表 */}
      {joinTokens.length > 0 && (
        <section className="admin-card p-4 sm:p-5">
          <h2 className="mb-3 flex items-center gap-2 text-base font-semibold text-gray-900">
            <KeyIcon className="size-5 text-gray-500" aria-hidden="true" />
            {t("Cluster Join Tokens", "集群批量接入令牌")}
          </h2>
          <div className="divide-y divide-gray-100">
            {joinTokens.map((item) => {
              const expired = item.expiresAt ? new Date(item.expiresAt).getTime() <= Date.now() : false;
              return (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-gray-900">{item.name}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                          item.isEnabled && !expired
                            ? "bg-green-100 text-green-700"
                            : "bg-gray-100 text-gray-600"
                        }`}
                      >
                        {expired
                          ? t("Expired", "已过期")
                          : item.isEnabled
                            ? t("Active", "可用")
                            : t("Disabled", "已停用")}
                      </span>
                      {item.pools.map((p) => (
                        <span
                          key={p}
                          className="rounded border border-gray-200 bg-gray-50 px-1.5 py-0.5 font-mono text-[11px] text-gray-600"
                        >
                          pool:{p}
                        </span>
                      ))}
                    </div>
                    <div className="flex flex-wrap gap-x-3 text-xs text-gray-500">
                      <span>
                        {t("Used", "已接入")}: {item.usedCount}
                        {item.maxUses !== null ? ` / ${item.maxUses}` : ` / ${t("∞", "不限")}`}
                      </span>
                      {item.expiresAt && (
                        <span>
                          {t("Expires", "过期时间")}: {new Date(item.expiresAt).toLocaleString(locale)}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleToggleJoin(item)}
                      className="admin-button admin-button-small"
                    >
                      {item.isEnabled ? t("Disable", "停用") : t("Enable", "启用")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeletingJoinId(item.id)}
                      className="admin-button admin-button-small text-red-600 hover:bg-red-50"
                      aria-label={t("Revoke join token", "撤销接入令牌")}
                    >
                      <TrashIcon className="size-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
