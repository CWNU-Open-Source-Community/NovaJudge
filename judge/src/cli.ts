#!/usr/bin/env node
import { parseAgentConfig, printCliHelp } from "./agent/config.js";
import { JudgeAgent } from "./agent/worker-loop.js";

async function main() {
  const parsed = parseAgentConfig();
  if (parsed.help) {
    printCliHelp();
    process.exit(0);
  }

  const agent = new JudgeAgent(parsed.config);

  const shutdown = (signal: string) => {
    console.log(`\nReceived ${signal}, shutting down gracefully...`);
    void agent.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await agent.start();
}

main().catch((error) => {
  console.error("❌ Judge agent exited with error:", error instanceof Error ? error.message : error);
  process.exit(1);
});
