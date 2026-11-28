import { createHash } from "node:crypto";
import { GoJudgeClient } from "../core/sandbox-client.js";
import type { ToolchainInfo } from "../protocol/index.js";

async function probeCommandVersion(
  client: GoJudgeClient,
  args: string[],
  env = ["PATH=/usr/bin:/bin:/usr/lib/jvm/java-21-openjdk-amd64/bin"],
): Promise<string | undefined> {
  try {
    const [result] = await client.run(
      {
        cmd: [
          {
            args,
            env,
            files: [
              { content: "" },
              { name: "stdout", max: 4096 },
              { name: "stderr", max: 4096 },
            ],
            cpuLimit: 3_000_000_000,
            clockLimit: 5_000_000_000,
            memoryLimit: 256 * 1024 * 1024,
            procLimit: 30,
          },
        ],
      },
      10_000,
    );
    const out = (result?.files?.stdout || result?.files?.stderr || "").trim();
    const firstLine = out.split(/\r?\n/)[0]?.trim();
    return firstLine || undefined;
  } catch {
    return undefined;
  }
}

export async function probeLocalToolchain(
  judgeUrl: string,
  customFetch?: typeof fetch,
): Promise<{ info: ToolchainInfo; hash: string }> {
  const client = new GoJudgeClient({ judgeUrl, fetch: customFetch });
  const version = await client.getVersion();

  let gccVersion: string | undefined;
  let gxxVersion: string | undefined;
  let javaVersion: string | undefined;
  let pypy3Version: string | undefined;

  if (version.online) {
    [gccVersion, gxxVersion, javaVersion, pypy3Version] = await Promise.all([
      probeCommandVersion(client, ["/usr/bin/gcc", "--version"]),
      probeCommandVersion(client, ["/usr/bin/g++", "--version"]),
      probeCommandVersion(client, ["/usr/lib/jvm/java-21-openjdk-amd64/bin/javac", "-version"]),
      probeCommandVersion(client, ["/usr/bin/pypy3", "--version"]),
    ]);
  }

  const info: ToolchainInfo = {
    goJudgeOnline: version.online,
    goJudgeVersion: version.version,
    gccVersion,
    gxxVersion,
    javaVersion,
    pypy3Version,
    arch: process.arch,
    platform: process.platform,
  };

  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        info.arch,
        info.goJudgeVersion,
        info.gccVersion ?? "",
        info.gxxVersion ?? "",
        info.javaVersion ?? "",
        info.pypy3Version ?? "",
      ]),
    )
    .digest("hex");

  return { info, hash };
}
