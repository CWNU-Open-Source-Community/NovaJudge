import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JudgeExecutor } from "../core/executor.js";
import type {
  ActiveJobSummary,
  JudgeJobManifest,
  JudgeNodeStatus,
  ToolchainInfo,
} from "../protocol/index.js";
import { ControlPlaneClient, ControlPlaneHttpError } from "./api-client.js";
import { ProblemBundleCache } from "./bundle-cache.js";
import type { JudgeAgentConfig } from "./config.js";
import { probeLocalToolchain } from "./toolchain.js";

interface SavedCredentials {
  controlPlaneUrl: string;
  nodeId: string;
  name: string;
  token: string;
}

export interface JudgeAgentDeps {
  fetch?: typeof fetch;
  executor?: JudgeExecutor;
  probeToolchain?: () => Promise<{ info: ToolchainInfo; hash: string }>;
}

export class JudgeAgent {
  private readonly config: JudgeAgentConfig;
  private readonly client: ControlPlaneClient;
  private readonly bundleCache: ProblemBundleCache;
  private readonly probeToolchainFn: () => Promise<{ info: ToolchainInfo; hash: string }>;
  private readonly customExecutor?: JudgeExecutor;
  private readonly customFetch?: typeof fetch;

  private executor!: JudgeExecutor;
  private nodeId = "";
  private nodeName = "";
  private nodeStatus: JudgeNodeStatus = "ENABLED";
  private assignedPools: string[];
  private toolchain!: { info: ToolchainInfo; hash: string };
  private cacheBytes = 0;

  private readonly startedAt = Date.now();
  private processedCount = 0;
  private readonly activeJobs = new Map<string, ActiveJobSummary>();
  private readonly claimAbortController = new AbortController();
  private pauseClaimController = new AbortController();

  private running = false;
  private stopping = false;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private toolchainTimer?: ReturnType<typeof setInterval>;
  private slotPromises: Promise<void>[] = [];

  constructor(config: JudgeAgentConfig, deps: JudgeAgentDeps = {}) {
    this.config = config;
    this.assignedPools = [...config.pools];
    this.customFetch = deps.fetch;
    this.customExecutor = deps.executor;
    this.client = new ControlPlaneClient({
      baseUrl: config.controlPlaneUrl,
      nodeToken: config.nodeToken,
      fetch: deps.fetch,
    });
    this.bundleCache = new ProblemBundleCache({
      cacheDir: config.cacheDir,
      maxBytes: config.cacheMaxBytes,
    });
    this.probeToolchainFn =
      deps.probeToolchain ?? (() => probeLocalToolchain(config.goJudgeApi, deps.fetch));
  }

  private async readSavedCredentials(): Promise<SavedCredentials | null> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.config.credentialsFile, "utf8")) as Partial<SavedCredentials>;
      if (
        parsed.controlPlaneUrl === this.config.controlPlaneUrl &&
        typeof parsed.token === "string" &&
        parsed.token.startsWith("njj_") &&
        typeof parsed.nodeId === "string"
      ) {
        return parsed as SavedCredentials;
      }
    } catch {
      // Ignore missing or unreadable saved credentials.
    }
    return null;
  }

  private async saveCredentials(creds: SavedCredentials): Promise<void> {
    await fs.mkdir(path.dirname(this.config.credentialsFile), { recursive: true });
    await fs.writeFile(
      this.config.credentialsFile,
      `${JSON.stringify(creds, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  private async ensureCredentials(): Promise<void> {
    if (this.config.nodeToken) {
      this.client.setNodeToken(this.config.nodeToken);
      return;
    }

    const saved = await this.readSavedCredentials();
    if (saved) {
      this.nodeId = saved.nodeId;
      this.nodeName = saved.name;
      this.client.setNodeToken(saved.token);
      console.log(`🔑 Loaded saved judge credentials for "${saved.name}" (${saved.nodeId}).`);
      return;
    }

    if (!this.config.joinToken) {
      throw new Error(
        "Missing judge credentials. Pass --token <njj_...> (or JUDGE_TOKEN) or --join-token <njjoin_...> (or JUDGE_JOIN_TOKEN).",
      );
    }

    console.log("📝 Registering judge node with control plane using join token...");
    const registered = await this.client.register(this.config.joinToken, {
      name: this.config.nodeName,
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      cpuCount: os.cpus().length,
      concurrency: this.config.concurrency,
      pools: this.config.pools,
      toolchain: this.toolchain.info,
      toolchainHash: this.toolchain.hash,
    });

    this.nodeId = registered.nodeId;
    this.nodeName = registered.name;
    this.nodeStatus = registered.status;
    this.assignedPools = registered.pools;
    this.client.setNodeToken(registered.token);

    await this.saveCredentials({
      controlPlaneUrl: this.config.controlPlaneUrl,
      nodeId: registered.nodeId,
      name: registered.name,
      token: registered.token,
    });
    console.log(`✅ Registered as "${registered.name}" (${registered.nodeId}) in pools [${registered.pools.join(", ")}].`);
  }

  async publishHeartbeat(): Promise<void> {
    const response = await this.client.heartbeat({
      pid: process.pid,
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      cpuCount: os.cpus().length,
      concurrency: this.config.concurrency,
      startedAt: this.startedAt,
      processed: this.processedCount,
      activeJobs: [...this.activeJobs.values()],
      judgeApi: this.config.goJudgeApi,
      toolchain: this.toolchain.info,
      toolchainHash: this.toolchain.hash,
      cacheBytes: this.cacheBytes,
    });
    const prevStatus = this.nodeStatus;
    this.nodeId = response.nodeId;
    this.nodeName = response.name;
    this.nodeStatus = response.status;
    this.assignedPools = response.pools;
    if (prevStatus !== this.nodeStatus) {
      console.log(`🔄 Node status changed: ${prevStatus} -> ${this.nodeStatus}`);
      if (this.nodeStatus !== "ENABLED") {
        // Immediately cancel any idle long-poll claim requests when entering DRAINING or DISABLED.
        this.pauseClaimController.abort();
      } else {
        this.pauseClaimController = new AbortController();
      }
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    this.toolchain = await this.probeToolchainFn();
    this.cacheBytes = await this.bundleCache.estimateCacheBytes();
    this.executor =
      this.customExecutor ??
      new JudgeExecutor({
        judgeUrl: this.config.goJudgeApi,
        cacheDir: this.config.cacheDir,
        toolchainKey: this.toolchain.hash,
        fetch: this.customFetch,
      });

    await this.ensureCredentials();

    // Retry initial heartbeat with bounded backoff so booting before Web is ready recovers automatically.
    let backoffMs = 1000;
    while (!this.stopping) {
      try {
        await this.publishHeartbeat();
        break;
      } catch (error) {
        if (error instanceof ControlPlaneHttpError && (error.status === 401 || error.status === 403)) {
          throw error;
        }
        console.warn(
          `⚠️  Waiting for control plane (${this.config.controlPlaneUrl}): ${error instanceof Error ? error.message : String(error)}. Retrying in ${backoffMs}ms...`,
        );
        await delay(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 15_000);
      }
    }

    console.log("🚀 NovaJudge Independent Judge Agent Ready");
    console.log(`   Node          : ${this.nodeName} (${this.nodeId})`);
    console.log(`   Control Plane : ${this.config.controlPlaneUrl}`);
    console.log(`   Pools         : ${this.assignedPools.join(", ")}`);
    console.log(`   Concurrency   : ${this.config.concurrency}`);
    console.log(`   go-judge      : ${this.config.goJudgeApi} (${this.toolchain.info.goJudgeOnline ? `online · ${this.toolchain.info.goJudgeVersion}` : "OFFLINE"})`);
    console.log(`   Cache Dir     : ${this.config.cacheDir}`);

    this.heartbeatTimer = setInterval(() => {
      void this.publishHeartbeat().catch((error) => {
        console.warn(`[${this.nodeName || "judge"}] Heartbeat error:`, error instanceof Error ? error.message : error);
      });
    }, this.config.heartbeatIntervalMs);
    this.heartbeatTimer.unref();

    this.toolchainTimer = setInterval(() => {
      void (async () => {
        this.toolchain = await this.probeToolchainFn();
        this.cacheBytes = await this.bundleCache.estimateCacheBytes();
      })().catch(() => {});
    }, 30_000);
    this.toolchainTimer.unref();

    this.slotPromises = Array.from({ length: this.config.concurrency }, (_, i) =>
      this.runSlot(i + 1),
    );
  }

  private async runSlot(slotIndex: number): Promise<void> {
    let errorBackoffMs = 1000;
    while (!this.stopping) {
      if (this.nodeStatus !== "ENABLED" || !this.toolchain.info.goJudgeOnline) {
        await delay(2000);
        continue;
      }

      let job: JudgeJobManifest | null = null;
      try {
        const claimSignal = AbortSignal.any([
          this.claimAbortController.signal,
          this.pauseClaimController.signal,
        ]);
        job = await this.client.claim(
          {
            pools: this.assignedPools,
            waitMs: this.config.claimWaitMs,
          },
          claimSignal,
        );
        errorBackoffMs = 1000;
      } catch (error) {
        if (this.stopping || this.claimAbortController.signal.aborted) break;
        if (this.pauseClaimController.signal.aborted || this.nodeStatus !== "ENABLED") {
          continue;
        }
        if (error instanceof ControlPlaneHttpError && error.status === 403) {
          this.nodeStatus = "DISABLED";
          console.error(`[slot-${slotIndex}] Node disabled by control plane. Pausing claims.`);
          await delay(5000);
          continue;
        }
        console.warn(
          `[slot-${slotIndex}] Claim failed: ${error instanceof Error ? error.message : String(error)}. Backing off ${errorBackoffMs}ms...`,
        );
        await delay(errorBackoffMs);
        errorBackoffMs = Math.min(errorBackoffMs * 2, 15_000);
        continue;
      }

      if (!job) continue;
      await this.processJob(slotIndex, job);
    }
  }

  private async reportResultWithRetry(
    job: JudgeJobManifest,
    body: Parameters<ControlPlaneClient["reportResult"]>[1],
  ): Promise<void> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.client.reportResult(job.jobId, body);
        return;
      } catch (error) {
        if (error instanceof ControlPlaneHttpError && (error.status === 409 || error.status === 404 || error.status === 400)) {
          console.warn(`[${job.jobId}] Result rejected (${error.status}): ${error.message}`);
          return;
        }
        if (attempt === 3) throw error;
        await delay(1000 * attempt);
      }
    }
  }

  private async processJob(slotIndex: number, job: JudgeJobManifest): Promise<void> {
    const summary: ActiveJobSummary = {
      jobId: job.jobId,
      kind: job.kind,
      submissionId: job.kind === "SUBMISSION" ? job.submissionId : undefined,
      problemId: job.problem.id,
      startedAt: Date.now(),
    };
    this.activeJobs.set(job.jobId, summary);
    void this.publishHeartbeat().catch(() => {});

    let latestProgress = {
      verdict: "JUDGING" as const,
      passedTests: 0,
      totalTests: job.problem.judgeConfig?.cases?.length ?? 0,
      finished: false,
    };
    let leaseLost = false;
    const renewIntervalMs = Math.min(15_000, Math.max(5_000, Math.floor((job.leaseMs || 60_000) / 3)));
    const renewTimer = setInterval(() => {
      void this.client
        .reportProgress(job.jobId, {
          leaseToken: job.leaseToken,
          ...latestProgress,
        })
        .catch((error) => {
          if (error instanceof ControlPlaneHttpError && error.status === 409) {
            leaseLost = true;
          }
        });
    }, renewIntervalMs);
    renewTimer.unref();

    let releaseBundle: (() => void) | undefined;
    try {
      let dataDir: string | undefined;
      if (job.problem.dataVersion) {
        const acquired = await this.bundleCache.acquire(
          job.problem.id,
          job.problem.dataVersion,
          (pid, ver) => this.client.downloadBundle(pid, ver),
        );
        dataDir = acquired.dataDir;
        releaseBundle = acquired.release;
      }

      if (job.kind === "SUBMISSION") {
        if (!dataDir) {
          throw new Error(`Submission ${job.submissionId} is missing a problem dataVersion.`);
        }
        console.log(`[slot-${slotIndex}] Judging submission ${job.submissionId} (problem #${job.problem.id}, ${job.language})`);
        let lastProgressSentAt = 0;

        const outcome = await this.executor.executeSubmission({
          submissionId: job.submissionId,
          problem: job.problem,
          language: job.language,
          code: job.code,
          dataDir,
          onProgress: async (progress) => {
            latestProgress = {
              verdict: "JUDGING",
              passedTests: progress.passedTests,
              totalTests: progress.totalTests,
              finished: progress.finished,
            };
            const now = Date.now();
            if (progress.finished || progress.passedTests === 0 || now - lastProgressSentAt >= 250) {
              lastProgressSentAt = now;
              await this.client
                .reportProgress(job.jobId, {
                  leaseToken: job.leaseToken,
                  ...progress,
                })
                .catch((error) => {
                  if (error instanceof ControlPlaneHttpError && error.status === 409) {
                    leaseLost = true;
                  }
                });
            }
          },
        });

        if (!leaseLost) {
          await this.reportResultWithRetry(job, {
            kind: "SUBMISSION",
            leaseToken: job.leaseToken,
            result: outcome,
          });
        }
        console.log(
          `[slot-${slotIndex}] Finished ${job.submissionId}: ${outcome.verdict} (${outcome.passedTests}/${outcome.totalTests}, ${outcome.timeUsed}ms)`,
        );
      } else {
        console.log(`[slot-${slotIndex}] Running sample debug ${job.debugId} (problem #${job.problem.id}, ${job.language})`);
        const debugResult = await this.executor.executeSampleDebug({
          problem: job.problem,
          language: job.language,
          code: job.code,
          dataDir,
        });
        if (!leaseLost) {
          await this.reportResultWithRetry(job, {
            kind: "SAMPLE_DEBUG",
            leaseToken: job.leaseToken,
            result: debugResult,
          });
        }
      }
      this.processedCount += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[slot-${slotIndex}] Job ${job.jobId} execution failed:`, message);
      if (!leaseLost) {
        await this.client
          .reportFail(job.jobId, {
            leaseToken: job.leaseToken,
            retryable: true,
            message,
          })
          .catch(() => {});
      }
    } finally {
      clearInterval(renewTimer);
      releaseBundle?.();
      this.activeJobs.delete(job.jobId);
      void this.publishHeartbeat().catch(() => {});
    }
  }

  async stop(graceTimeoutMs = 60_000): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    console.log(`⏹️  Draining judge agent (${this.activeJobs.size} active job(s))...`);
    this.claimAbortController.abort();

    const waitAll = Promise.allSettled(this.slotPromises);
    await Promise.race([waitAll, delay(graceTimeoutMs)]);

    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.toolchainTimer) clearInterval(this.toolchainTimer);
    this.running = false;
  }
}
