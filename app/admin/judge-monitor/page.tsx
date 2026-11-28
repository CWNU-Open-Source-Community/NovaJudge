import { createAdminLocale } from "@/lib/admin-locale";
import { getLanguage } from "@/lib/get-dictionary";
import { getMonitorStats } from "@/lib/monitor";
import { getJudgeClusterOverview } from "@/lib/worker-registry";
import { AdminPageHeader } from "@/components/admin/AdminPage";
import MonitorClient from "./MonitorClient";
import JudgeNodeManager from "./JudgeNodeManager";
import { listJudgeJoinTokens } from "./actions";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  const { t } = createAdminLocale(await getLanguage());
  return { title: t("Judge Monitor", "判题监控") };
}

export default async function JudgeMonitorPage() {
  const [{ t }, stats, cluster, joinTokens] = await Promise.all([
    getLanguage().then(createAdminLocale),
    getMonitorStats(),
    getJudgeClusterOverview(),
    listJudgeJoinTokens(),
  ]);

  const controlPlaneUrl = (process.env.NOVAJUDGE_URL || "").trim().replace(/\/+$/, "");

  return (
    <div className="space-y-5 sm:space-y-6">
      <AdminPageHeader
        title={t("Judge Monitor & Nodes", "判题监控与评测机集群")}
        description={t(
          "Inspect the judge queue, verdicts, and connect dedicated cloud, lab, or local judge servers.",
          "查看判题队列与提交走势，管理并一键接入本地、云端或机房独立评测服务器。",
        )}
      />

      <MonitorClient initial={stats} />
      <JudgeNodeManager
        initialCluster={cluster}
        initialJoinTokens={joinTokens}
        controlPlaneUrl={controlPlaneUrl}
      />
    </div>
  );
}
