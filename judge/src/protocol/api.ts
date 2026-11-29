import type { PolygonJudgeConfig } from "./problem-config.js";
import type { JudgeVerdict, SampleDebugVerdict, TerminalVerdict } from "./verdicts.js";

export type JudgeNodeStatus = "ENABLED" | "DRAINING" | "DISABLED";
export type JudgeJobKind = "SUBMISSION" | "SAMPLE_DEBUG";

export interface JudgeSampleInput {
  input: string;
  output: string;
}

export interface CommunicationTrace {
  firstOutput: string;
  secondInput: string;
  firstTimeUsedMs: number;
  secondTimeUsedMs: number;
}

export interface SampleDebugResult {
  sampleIndex: number;
  input: string;
  expectedOutput: string;
  actualOutput: string;
  verdict: SampleDebugVerdict;
  timeUsedMs?: number;
  memoryUsedKb?: number;
  message?: string;
  communication?: CommunicationTrace;
}

export interface DebugAllSamplesResult {
  compile: {
    ok: boolean;
    message?: string;
  };
  results: SampleDebugResult[];
  summary: {
    total: number;
    passed: number;
  };
  message?: string;
}

export interface JudgeConfigPayload {
  cases?: { input: string; output?: string }[];
  checker?: string;
  interactor?: string;
  communicator?: string;
  communication?: { output_limit?: number };
  polygon?: PolygonJudgeConfig;
  time_limit_rate?: Partial<Record<"c" | "cpp" | "java" | "pypy3", number>>;
  memory_limit_rate?: Partial<Record<"c" | "cpp" | "java" | "pypy3", number>>;
}

export interface ToolchainInfo {
  goJudgeOnline: boolean;
  goJudgeVersion: string;
  gccVersion?: string;
  gxxVersion?: string;
  javaVersion?: string;
  pypy3Version?: string;
  arch: string;
  platform: string;
}

export interface ActiveJobSummary {
  jobId: string;
  kind: JudgeJobKind;
  submissionId?: string;
  problemId: number;
  startedAt: number;
}

export interface JudgeRegisterRequest {
  name?: string;
  hostname: string;
  platform: string;
  arch: string;
  cpuCount: number;
  concurrency: number;
  pools?: string[];
  toolchain?: ToolchainInfo;
  toolchainHash?: string;
}

export interface JudgeRegisterResponse {
  nodeId: string;
  name: string;
  token: string;
  pools: string[];
  status: JudgeNodeStatus;
}

export interface JudgeHeartbeatRequest {
  pid: number;
  hostname: string;
  platform: string;
  arch: string;
  cpuCount: number;
  concurrency: number;
  startedAt: number;
  processed: number;
  activeJobs: ActiveJobSummary[];
  judgeApi: string;
  toolchain: ToolchainInfo;
  toolchainHash: string;
  cacheBytes?: number;
}

export interface JudgeHeartbeatResponse {
  nodeId: string;
  name: string;
  status: JudgeNodeStatus;
  pools: string[];
  serverTime: number;
}

export interface JudgeClaimRequest {
  pools?: string[];
  waitMs?: number;
}

export interface SubmissionJobManifest {
  kind: "SUBMISSION";
  jobId: string;
  leaseToken: string;
  leaseMs: number;
  submissionId: string;
  problem: {
    id: number;
    type: string;
    defaultTimeLimit: number;
    defaultMemoryLimit: number;
    judgeConfig: JudgeConfigPayload | null;
    dataVersion: string;
  };
  language: string;
  code: string;
}

export interface SampleDebugJobManifest {
  kind: "SAMPLE_DEBUG";
  jobId: string;
  leaseToken: string;
  leaseMs: number;
  debugId: string;
  problem: {
    id: number;
    type: string;
    defaultTimeLimit: number;
    defaultMemoryLimit: number;
    judgeConfig: JudgeConfigPayload | null;
    samples: JudgeSampleInput[];
    dataVersion: string | null;
  };
  language: string;
  code: string;
}

export type JudgeJobManifest = SubmissionJobManifest | SampleDebugJobManifest;

export interface JudgeProgressRequest {
  leaseToken: string;
  verdict: JudgeVerdict;
  passedTests: number;
  totalTests: number;
  finished: boolean;
}

export interface JudgeProgressResponse {
  ok: true;
  leaseExpiresAt: number;
}

export interface SubmissionJudgeOutcome {
  verdict: TerminalVerdict;
  timeUsed: number;
  memoryUsed: number;
  errorMessage: string;
  passedTests: number;
  totalTests: number;
}

export type JudgeResultRequest =
  | {
      kind: "SUBMISSION";
      leaseToken: string;
      result: SubmissionJudgeOutcome;
    }
  | {
      kind: "SAMPLE_DEBUG";
      leaseToken: string;
      result: DebugAllSamplesResult;
    };

export interface JudgeResultResponse {
  accepted: boolean;
  reason?: string;
}

export interface JudgeFailRequest {
  leaseToken: string;
  retryable: boolean;
  message: string;
}

export interface JudgeFailResponse {
  ok: true;
  requeued: boolean;
}

export const JUDGE_NODE_TOKEN_PREFIX = "njj_";
export const JUDGE_JOIN_TOKEN_PREFIX = "njjoin_";
export const DEFAULT_JUDGE_POOL = "default";
export const DEFAULT_LEASE_MS = 60_000;
export const MAX_CLAIM_WAIT_MS = 25_000;

export function normalizePoolNames(pools: unknown): string[] {
  if (!Array.isArray(pools)) return [DEFAULT_JUDGE_POOL];
  const valid = pools
    .map((item) => (typeof item === "string" ? item.trim().toLowerCase() : ""))
    .filter((item) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(item));
  return valid.length > 0 ? [...new Set(valid)] : [DEFAULT_JUDGE_POOL];
}
