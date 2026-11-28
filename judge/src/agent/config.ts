import os from "node:os";
import path from "node:path";
import { DEFAULT_JUDGE_POOL, normalizePoolNames } from "../protocol/index.js";

export interface JudgeAgentConfig {
  controlPlaneUrl: string;
  nodeToken?: string;
  joinToken?: string;
  nodeName?: string;
  concurrency: number;
  pools: string[];
  goJudgeApi: string;
  cacheDir: string;
  credentialsFile: string;
  cacheMaxBytes: number;
  heartbeatIntervalMs: number;
  claimWaitMs: number;
}

function readArgValue(args: string[], index: number): { value?: string; consumed: number } {
  const current = args[index];
  const eqIndex = current.indexOf("=");
  if (eqIndex !== -1) {
    return { value: current.slice(eqIndex + 1).trim(), consumed: 1 };
  }
  const next = args[index + 1];
  if (next && !next.startsWith("-")) {
    return { value: next.trim(), consumed: 2 };
  }
  return { value: undefined, consumed: 1 };
}

export function printCliHelp() {
  console.log(`NovaJudge Independent Judge Agent

Usage:
  novajudge-judge [options]

Options:
  --url <url>               Control plane URL (env: CONTROL_PLANE_URL / NOVAJUDGE_URL)
  --token <njj_...>         Dedicated judge node token (env: JUDGE_TOKEN / JUDGE_NODE_TOKEN)
  --join-token <njjoin_...> Cluster join token for auto-registration (env: JUDGE_JOIN_TOKEN)
  --name <name>             Optional node display name when registering (env: JUDGE_NAME / JUDGE_ID)
  --concurrency <n>         Concurrent judging slots (env: JUDGE_CONCURRENCY)
  --pools <a,b>             Comma-separated judge pools (env: JUDGE_POOLS, default: default)
  --go-judge <url>          Local go-judge API URL (env: GO_JUDGE_API, default: http://127.0.0.1:5050)
  --cache-dir <dir>         Local cache directory (env: JUDGE_CACHE_DIR)
  --credentials-file <path> Saved credentials path for join-token registration (env: JUDGE_CREDENTIALS_FILE)
  --cache-max-gb <n>        Max local bundle cache size in GB (env: JUDGE_CACHE_MAX_GB, default: 20)
  -h, --help                Show this help message
`);
}

export function parseAgentConfig(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): { help: true } | { help: false; config: JudgeAgentConfig } {
  const cli: Record<string, string> = {};
  for (let i = 0; i < argv.length; ) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") return { help: true };
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    const map: Record<string, string> = {
      "--url": "url",
      "-u": "url",
      "--token": "token",
      "-t": "token",
      "--join-token": "joinToken",
      "--name": "name",
      "--id": "name",
      "-i": "name",
      "--concurrency": "concurrency",
      "-c": "concurrency",
      "--pools": "pools",
      "--go-judge": "goJudge",
      "--cache-dir": "cacheDir",
      "--credentials-file": "credentialsFile",
      "--cache-max-gb": "cacheMaxGb",
    };
    const key = map[flag];
    if (key) {
      const { value, consumed } = readArgValue(argv, i);
      if (value) cli[key] = value;
      i += consumed;
    } else {
      i += 1;
    }
  }

  const rawUrl = cli.url || env.CONTROL_PLANE_URL || env.NOVAJUDGE_URL || "http://127.0.0.1:3001";
  const controlPlaneUrl = rawUrl.trim().replace(/\/+$/, "");

  const nodeToken =
    (cli.token || env.JUDGE_TOKEN || env.JUDGE_NODE_TOKEN || env.JUDGE_BOOTSTRAP_TOKEN || "").trim() ||
    undefined;
  const joinToken = (cli.joinToken || env.JUDGE_JOIN_TOKEN || "").trim() || undefined;
  const nodeName = (cli.name || env.JUDGE_NAME || env.JUDGE_ID || "").trim() || undefined;

  const defaultConcurrency = Math.max(1, Math.min(4, Math.max(1, os.cpus().length - 1)));
  const rawConcurrency = Number(cli.concurrency || env.JUDGE_CONCURRENCY || defaultConcurrency);
  const concurrency =
    Number.isFinite(rawConcurrency) && rawConcurrency > 0
      ? Math.floor(rawConcurrency)
      : defaultConcurrency;

  const rawPools = (cli.pools || env.JUDGE_POOLS || DEFAULT_JUDGE_POOL).split(",");
  const pools = normalizePoolNames(rawPools);

  const goJudgeApi = (cli.goJudge || env.GO_JUDGE_API || "http://127.0.0.1:5050")
    .trim()
    .replace(/\/+$/, "");

  const cacheDir = path.resolve(
    cli.cacheDir ||
      env.JUDGE_CACHE_DIR ||
      path.join(os.homedir(), ".novajudge-judge", "cache"),
  );
  const credentialsFile = path.resolve(
    cli.credentialsFile ||
      env.JUDGE_CREDENTIALS_FILE ||
      path.join(cacheDir, "credentials.json"),
  );

  const rawMaxGb = Number(cli.cacheMaxGb || env.JUDGE_CACHE_MAX_GB || 20);
  const cacheMaxGb = Number.isFinite(rawMaxGb) && rawMaxGb > 0 ? rawMaxGb : 20;

  return {
    help: false,
    config: {
      controlPlaneUrl,
      nodeToken,
      joinToken,
      nodeName,
      concurrency,
      pools,
      goJudgeApi,
      cacheDir,
      credentialsFile,
      cacheMaxBytes: Math.floor(cacheMaxGb * 1024 * 1024 * 1024),
      heartbeatIntervalMs: 5_000,
      claimWaitMs: 20_000,
    },
  };
}
