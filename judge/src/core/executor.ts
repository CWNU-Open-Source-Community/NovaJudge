import { promises as fs } from "node:fs";
import {
  LANGUAGES,
  getPolygonJudgeConfig,
  resolveJudgeDataPath,
  type DebugAllSamplesResult,
  type JudgeConfigPayload,
  type JudgeSampleInput,
  type JudgeVerdict,
  type LanguageConfig,
  type SampleDebugResult,
  type SampleDebugVerdict,
  type SubmissionJudgeOutcome,
  type TerminalVerdict,
} from "../protocol/index.js";
import { runCommunicationCase } from "./communication.js";
import { runPolygonCase } from "./polygon.js";
import { createLocalJudgeProgramCompiler, type JudgeProgramRole } from "./program-cache.js";
import { getRunTimeLimits, getTimeLimitFailure } from "./runtime-limits.js";
import { GoJudgeClient } from "./sandbox-client.js";

const DEFAULT_STACK_SIZE_KB = 2097152;

export interface JudgeProgressEvent {
  verdict: JudgeVerdict;
  passedTests: number;
  totalTests: number;
  finished: boolean;
}

export interface SubmissionExecutionProblem {
  id: number;
  type: string;
  defaultTimeLimit: number;
  defaultMemoryLimit: number;
  judgeConfig: JudgeConfigPayload | null;
}

export interface SampleDebugExecutionProblem extends SubmissionExecutionProblem {
  samples: JudgeSampleInput[];
}

export interface JudgeExecutorOptions {
  judgeUrl: string;
  cacheDir: string;
  toolchainKey?: string;
  stackSizeKb?: number;
  watchdogMs?: number;
  requestTimeoutMs?: number;
  testlibPath?: string;
  fetch?: typeof fetch;
  compileJudgeProgram?: (dataDir: string, sourceName: string, role?: JudgeProgramRole) => Promise<string>;
}

const STANDARD_ENV = [
  "PATH=/usr/bin:/bin:/usr/lib/jvm/java-21-openjdk-amd64/bin",
  "LANG=en_US.UTF-8",
  "JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64",
];

const COMPILE_ENV = [
  "PATH=/usr/bin:/bin:/usr/lib/jvm/java-21-openjdk-amd64/bin",
  "LANG=en_US.UTF-8",
  "LC_ALL=en_US.UTF-8",
  "JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64",
];

function cleanOutput(str: string): string {
  if (!str) return "";
  return str
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .trim();
}

/** Static test inputs run on Linux; CRLF must not become an extra character in input()/getline(). */
export function normalizeTestInput(input: string): string {
  return input.replace(/\r\n/g, "\n");
}

function getLanguageLimits(
  problem: Pick<SubmissionExecutionProblem, "defaultTimeLimit" | "defaultMemoryLimit" | "judgeConfig">,
  language: string,
) {
  const judgeConfig = problem.judgeConfig;
  let timeLimitRate = judgeConfig?.time_limit_rate?.[language as "c" | "cpp" | "java" | "pypy3"] || 1;
  let memoryLimitRate = judgeConfig?.memory_limit_rate?.[language as "c" | "cpp" | "java" | "pypy3"] || 1;

  if (language === "java") {
    timeLimitRate *= 2;
    memoryLimitRate *= 2;
  }

  return {
    timeLimit: problem.defaultTimeLimit * 1_000_000 * timeLimitRate,
    memoryLimit: problem.defaultMemoryLimit * 1024 * 1024 * memoryLimitRate,
  };
}

function buildProgramCopyIn(params: {
  executableFileId?: string;
  langConfig: LanguageConfig;
  code: string;
}) {
  const { executableFileId, langConfig, code } = params;
  if (executableFileId) {
    return { [langConfig.exeName]: { fileId: executableFileId } };
  }
  return { [langConfig.srcName]: { content: code } };
}

function mapRunStatusToDebugVerdict(status: string): SampleDebugVerdict {
  if (status === "Time Limit Exceeded") return "TLE";
  if (status === "Memory Limit Exceeded") return "MLE";
  if (status === "Internal Error" || status === "File Error") return "SE";
  if (status === "Accepted") return "AC";
  return "RE";
}

function mapProtocolVerdictToSample(verdict: TerminalVerdict): SampleDebugVerdict {
  switch (verdict) {
    case "ACCEPTED": return "AC";
    case "WRONG_ANSWER": return "WA";
    case "PRESENTATION_ERROR": return "PE";
    case "TIME_LIMIT_EXCEEDED": return "TLE";
    case "MEMORY_LIMIT_EXCEEDED": return "MLE";
    case "RUNTIME_ERROR": return "RE";
    case "COMPILE_ERROR": return "CE";
    default: return "SE";
  }
}

export class JudgeExecutor {
  private readonly client: GoJudgeClient;
  private readonly compileJudgeProgram: (dataDir: string, sourceName: string, role?: JudgeProgramRole) => Promise<string>;
  private readonly stackSizeBytes: number;
  private readonly watchdogMs?: number;

  constructor(options: JudgeExecutorOptions) {
    this.client = new GoJudgeClient({
      judgeUrl: options.judgeUrl,
      fetch: options.fetch,
      requestTimeoutMs: options.requestTimeoutMs,
    });
    this.compileJudgeProgram =
      options.compileJudgeProgram ??
      createLocalJudgeProgramCompiler({
        judgeUrl: options.judgeUrl,
        cacheDir: options.cacheDir,
        toolchainKey: options.toolchainKey,
        testlibPath: options.testlibPath,
        fetch: options.fetch,
        timeoutMs: options.requestTimeoutMs,
      });
    const configuredStack = Number(process.env.JUDGE_STACK_KB || DEFAULT_STACK_SIZE_KB);
    const stackKb = options.stackSizeKb ?? (Number.isFinite(configuredStack) && configuredStack > 0 ? configuredStack : DEFAULT_STACK_SIZE_KB);
    this.stackSizeBytes = stackKb * 1024;
    this.watchdogMs = options.watchdogMs;
  }

  private runLimits(cpuLimit: number) {
    return getRunTimeLimits(cpuLimit, this.watchdogMs);
  }

  private async compileUserCode(language: string, code: string) {
    const langConfig = LANGUAGES[language];
    if (!langConfig) {
      throw new Error(`Unsupported Language: ${language}`);
    }
    if (!langConfig.compileCmd) {
      return { ok: true as const, langConfig, executableFileId: "" };
    }

    const compileLimits = this.runLimits(10_000_000_000);
    const compileRes = await this.client.run({
      cmd: [
        {
          args: langConfig.compileCmd,
          env: COMPILE_ENV,
          files: [
            { content: "" },
            { name: "stdout", max: 1_000_000 },
            { name: "stderr", max: 1_000_000 },
          ],
          ...compileLimits,
          memoryLimit: 1024 * 1024 * 1024,
          procLimit: 50,
          copyIn: {
            [langConfig.srcName]: { content: code },
          },
          copyOut: ["stdout", "stderr"],
          copyOutCached: [langConfig.exeName],
        },
      ],
    });

    const result = compileRes[0];
    const compileTimeout = getTimeLimitFailure(result, compileLimits);
    if (compileTimeout?.verdict === "SYSTEM_ERROR") {
      throw new Error(compileTimeout.message);
    }
    if (result.status !== "Accepted") {
      return {
        ok: false as const,
        langConfig,
        message: result.files?.stderr || result.files?.stdout || "Compilation Failed",
      };
    }

    return {
      ok: true as const,
      langConfig,
      executableFileId: result.fileIds?.[langConfig.exeName] || "",
    };
  }

  private async verifyCasesExist(
    dataDir: string,
    problemType: string,
    cases: { input: string; output?: string }[],
  ): Promise<void> {
    for (const caseItem of cases) {
      try {
        if (caseItem.input !== "/dev/null") {
          await fs.access(resolveJudgeDataPath(dataDir, caseItem.input));
        }
        const allowMissingOutput =
          caseItem.output === "/dev/null" ||
          (["communication", "interactive"].includes(problemType) && !caseItem.output);
        if (!allowMissingOutput) {
          if (!caseItem.output) throw new Error("Test case output is required.");
          await fs.access(resolveJudgeDataPath(dataDir, caseItem.output));
        }
      } catch {
        throw new Error(
          `Missing data files: ${caseItem.input} or ${caseItem.output}. Make sure they exist or use /dev/null.`,
        );
      }
    }
  }

  private async readSingleTestCase(
    dataDir: string,
    problemType: string,
    caseItem: { input: string; output?: string },
  ): Promise<{ in: string; out: string }> {
    try {
      const inputContent = caseItem.input === "/dev/null"
        ? ""
        : await fs.readFile(resolveJudgeDataPath(dataDir, caseItem.input), "utf-8");

      let outputContent = "";
      if (caseItem.output === "/dev/null" || (["communication", "interactive"].includes(problemType) && !caseItem.output)) {
        outputContent = "";
      } else {
        if (!caseItem.output) throw new Error("Test case output is required.");
        outputContent = await fs.readFile(resolveJudgeDataPath(dataDir, caseItem.output), "utf-8");
      }

      return {
        in: normalizeTestInput(inputContent),
        out: outputContent,
      };
    } catch {
      throw new Error(
        `Missing data files: ${caseItem.input} or ${caseItem.output}. Make sure they exist or use /dev/null.`,
      );
    }
  }

  private async runProblemProtocolCase(params: {
    problem: SubmissionExecutionProblem;
    language: string;
    code: string;
    sample: JudgeSampleInput;
    langConfig: LanguageConfig;
    executableFileId: string;
    communicatorFileId?: string;
    checkerFileId?: string;
    interactorFileId?: string;
    captureTrace?: boolean;
  }) {
    const { problem, language, code, sample, langConfig, executableFileId, communicatorFileId } = params;
    const { timeLimit, memoryLimit } = getLanguageLimits(problem, language);
    const judgeConfig = problem.judgeConfig;
    const options = {
      args: langConfig.runCmd,
      env: STANDARD_ENV,
      program: buildProgramCopyIn({ executableFileId, langConfig, code }),
      input: sample.input,
      answer: sample.output,
      timeLimit,
      memoryLimit,
      stackLimit: this.stackSizeBytes,
      captureTrace: params.captureTrace,
      watchdogMs: this.watchdogMs,
    };
    const execute = (request: { cmd: { clockLimit: number }[] }) =>
      this.client.run(
        request,
        Math.ceil(Math.max(...request.cmd.map((cmd) => cmd.clockLimit)) / 1_000_000) + 60_000,
      );
    const polygon = getPolygonJudgeConfig(judgeConfig?.polygon);
    if (polygon) {
      return runPolygonCase({
        ...options,
        execute,
        polygon,
        communication: judgeConfig?.communication,
        checkerFileId: params.checkerFileId || "",
        interactorFileId: params.interactorFileId,
      });
    }
    return runCommunicationCase({
      ...options,
      execute,
      communicatorFileId: communicatorFileId || "",
      config: judgeConfig?.communication,
    });
  }

  private async runNonInteractiveSample(params: {
    problem: SubmissionExecutionProblem;
    language: string;
    code: string;
    sample: JudgeSampleInput;
    sampleIndex: number;
    langConfig: LanguageConfig;
    executableFileId?: string;
    checkerFileId?: string;
  }): Promise<SampleDebugResult> {
    const { problem, language, code, sample, sampleIndex, langConfig, executableFileId, checkerFileId } = params;
    const { timeLimit, memoryLimit } = getLanguageLimits(problem, language);
    const runLimits = this.runLimits(timeLimit);

    const runResults = await this.client.run({
      cmd: [
        {
          args: langConfig.runCmd,
          env: STANDARD_ENV,
          files: [
            { content: sample.input },
            { name: "stdout", max: 10_485_760 },
            { name: "stderr", max: 10_485_760 },
          ],
          ...runLimits,
          memoryLimit,
          procLimit: 50,
          stackLimit: this.stackSizeBytes,
          copyIn: buildProgramCopyIn({ executableFileId, langConfig, code }),
        },
      ],
    });
    const runResult = runResults[0];
    const actualOutput = runResult.files?.stdout || "";
    const timeUsedMs = Number.isFinite(runResult.time)
      ? Math.floor(runResult.time / 1_000_000)
      : undefined;
    const memoryUsedKb = Number.isFinite(runResult.memory)
      ? Math.floor(runResult.memory / 1024)
      : undefined;

    const timeoutFailure = getTimeLimitFailure(runResult, runLimits);
    if (timeoutFailure || runResult.status !== "Accepted") {
      return {
        sampleIndex,
        input: sample.input,
        expectedOutput: sample.output,
        actualOutput,
        verdict: timeoutFailure
          ? (timeoutFailure.verdict === "TIME_LIMIT_EXCEEDED" ? "TLE" : "SE")
          : mapRunStatusToDebugVerdict(runResult.status),
        timeUsedMs,
        memoryUsedKb,
        message: timeoutFailure?.message || runResult.error || runResult.files?.stderr || runResult.status,
      };
    }

    if (problem.type === "spj") {
      if (!checkerFileId) {
        return {
          sampleIndex,
          input: sample.input,
          expectedOutput: sample.output,
          actualOutput,
          verdict: "SE",
          timeUsedMs,
          memoryUsedKb,
          message: "Checker is not available.",
        };
      }

      const checkerRes = await this.client.run({
        cmd: [
          {
            args: ["./checker", "input.in", "user.out", "answer.out"],
            env: ["PATH=/usr/bin:/bin"],
            files: [
              { content: "", name: "stdout", max: 10_485_760 },
              { content: "", name: "stderr", max: 10_485_760 },
            ],
            ...this.runLimits(10_000_000_000),
            memoryLimit: 512 * 1024 * 1024,
            procLimit: 50,
            copyIn: {
              checker: { fileId: checkerFileId },
              "input.in": { content: sample.input },
              "user.out": { content: actualOutput },
              "answer.out": { content: sample.output },
            },
          },
        ],
      });
      const checkerResult = checkerRes[0];
      return {
        sampleIndex,
        input: sample.input,
        expectedOutput: sample.output,
        actualOutput,
        verdict: !["Accepted", "Nonzero Exit Status"].includes(checkerResult.status)
          ? "SE"
          : checkerResult.exitStatus === 0 ? "AC" : "WA",
        timeUsedMs,
        memoryUsedKb,
        message:
          checkerResult.error || checkerResult.files?.stderr || checkerResult.files?.stdout || checkerResult.status,
      };
    }

    return {
      sampleIndex,
      input: sample.input,
      expectedOutput: sample.output,
      actualOutput,
      verdict: cleanOutput(actualOutput) === cleanOutput(sample.output) ? "AC" : "WA",
      timeUsedMs,
      memoryUsedKb,
    };
  }

  async executeSampleDebug(params: {
    problem: SampleDebugExecutionProblem;
    code: string;
    language: string;
    dataDir?: string;
  }): Promise<DebugAllSamplesResult> {
    const { problem, code, language, dataDir } = params;
    const judgeConfig = problem.judgeConfig;
    const polygon = getPolygonJudgeConfig(judgeConfig?.polygon);

    if (problem.type === "interactive" && !polygon) {
      return {
        compile: {
          ok: false,
          message: "Interactive problems are not supported in sample debugging yet.",
        },
        results: [],
        summary: { total: 0, passed: 0 },
      };
    }

    let samples = Array.isArray(problem.samples)
      ? problem.samples.map((sample) => ({ ...sample, input: normalizeTestInput(sample.input) }))
      : [];

    let executableFileId = "";
    let checkerFileId = "";
    let communicatorFileId = "";
    let interactorFileId = "";

    try {
      if (polygon?.sample_cases !== undefined) {
        if (!dataDir) throw new Error("Problem test data directory is required for Polygon sample debugging.");
        const loaded: JudgeSampleInput[] = [];
        for (const index of polygon.sample_cases) {
          const item = judgeConfig?.cases?.[index - 1];
          if (!item) throw new Error(`Polygon sample test ${index} is missing.`);
          const loadedCase = await this.readSingleTestCase(dataDir, problem.type, item);
          loaded.push({ input: loadedCase.in, output: loadedCase.out });
        }
        samples = loaded;
      }

      if (samples.length === 0) {
        return {
          compile: { ok: true },
          results: [],
          summary: { total: 0, passed: 0 },
          message: polygon
            ? "The Polygon package has no judge tests marked as samples. Use a full test submission."
            : "No samples available for this problem.",
        };
      }

      const compileResult = await this.compileUserCode(language, code);
      if (!compileResult.ok) {
        return {
          compile: { ok: false, message: compileResult.message },
          results: [],
          summary: { total: samples.length, passed: 0 },
        };
      }
      executableFileId = compileResult.executableFileId;

      if (problem.type === "communication" && !polygon) {
        if (!judgeConfig?.communicator) throw new Error("Communication judge is not configured for this problem.");
        if (!dataDir) throw new Error("Problem data directory is required.");
        communicatorFileId = await this.compileJudgeProgram(dataDir, judgeConfig.communicator, "communicator");
      }

      if (problem.type === "spj" || polygon) {
        if (!judgeConfig?.checker) {
          return {
            compile: { ok: false, message: "Checker is not configured for this problem." },
            results: [],
            summary: { total: samples.length, passed: 0 },
          };
        }
        if (!dataDir) throw new Error("Problem data directory is required.");
        checkerFileId = await this.compileJudgeProgram(dataDir, judgeConfig.checker, "checker");
      }

      if (polygon?.interactor_runs.length) {
        if (!judgeConfig?.interactor) throw new Error("Polygon interactor is not configured for this problem.");
        if (!dataDir) throw new Error("Problem data directory is required.");
        interactorFileId = await this.compileJudgeProgram(dataDir, judgeConfig.interactor, "interactor");
      }

      const results: SampleDebugResult[] = [];
      for (let i = 0; i < samples.length; i++) {
        if (problem.type === "communication" || polygon) {
          const result = await this.runProblemProtocolCase({
            problem,
            language,
            code,
            sample: samples[i],
            langConfig: compileResult.langConfig,
            executableFileId,
            communicatorFileId,
            checkerFileId,
            interactorFileId,
            captureTrace: true,
          });
          results.push({
            sampleIndex: i + 1,
            input: samples[i].input,
            expectedOutput: samples[i].output,
            actualOutput: result.actualOutput,
            verdict: mapProtocolVerdictToSample(result.verdict),
            timeUsedMs: result.timeUsedMs,
            memoryUsedKb: result.memoryUsedKb,
            message: result.message,
            communication: result.communication,
          });
          continue;
        }
        results.push(
          await this.runNonInteractiveSample({
            problem,
            language,
            code,
            sample: samples[i],
            sampleIndex: i + 1,
            langConfig: compileResult.langConfig,
            executableFileId,
            checkerFileId,
          }),
        );
      }

      return {
        compile: { ok: true },
        results,
        summary: {
          total: results.length,
          passed: results.filter((item) => item.verdict === "AC").length,
        },
      };
    } catch (error) {
      const err = error as Error;
      return {
        compile: { ok: false, message: err.message || "Sample debugging failed." },
        results: [],
        summary: { total: samples.length, passed: 0 },
      };
    } finally {
      await Promise.all(
        [executableFileId, checkerFileId, communicatorFileId, interactorFileId]
          .filter(Boolean)
          .map((id) => this.client.deleteFile(id)),
      );
    }
  }

  async executeSubmission(params: {
    submissionId: string;
    problem: SubmissionExecutionProblem;
    language: string;
    code: string;
    dataDir: string;
    onProgress?: (progress: JudgeProgressEvent) => Promise<void>;
  }): Promise<SubmissionJudgeOutcome> {
    const { submissionId, problem, language, code, dataDir, onProgress } = params;
    const reportProgress = async (event: JudgeProgressEvent) => {
      if (onProgress) await onProgress(event);
    };

    let executableFileId = "";
    let checkerFileId = "";
    let interactorFileId = "";
    let communicatorFileId = "";

    try {
      const langConfig = LANGUAGES[language];
      if (!langConfig) throw new Error(`Unsupported Language: ${language}`);

      const judgeConfig = problem.judgeConfig;
      if (!judgeConfig || !Array.isArray(judgeConfig.cases) || judgeConfig.cases.length === 0) {
        throw new Error("No judge configuration or test cases found.");
      }
      const cases = judgeConfig.cases;
      const polygon = getPolygonJudgeConfig(judgeConfig.polygon);

      // Verify data files exist before compiling without loading all test cases into RAM at once.
      await this.verifyCasesExist(dataDir, problem.type, cases);

      await reportProgress({
        verdict: "JUDGING",
        passedTests: 0,
        totalTests: cases.length,
        finished: false,
      });

      const compileResult = await this.compileUserCode(language, code);
      if (!compileResult.ok) {
        await reportProgress({
          verdict: "COMPILE_ERROR",
          passedTests: 0,
          totalTests: cases.length,
          finished: true,
        });
        return {
          verdict: "COMPILE_ERROR",
          timeUsed: 0,
          memoryUsed: 0,
          errorMessage: compileResult.message,
          passedTests: 0,
          totalTests: cases.length,
        };
      }
      executableFileId = compileResult.executableFileId;

      const isSpj = problem.type === "spj";
      const isInteractive = problem.type === "interactive";
      const isCommunication = problem.type === "communication";

      if (isCommunication && !polygon) {
        if (!judgeConfig.communicator) throw new Error("Communication judge is not configured for this problem.");
        communicatorFileId = await this.compileJudgeProgram(dataDir, judgeConfig.communicator, "communicator");
      }

      if (polygon && !judgeConfig.checker) throw new Error("Polygon checker is not configured for this problem.");
      if (polygon?.interactor_runs.length && !judgeConfig.interactor) {
        throw new Error("Polygon interactor is not configured for this problem.");
      }

      if ((isSpj || polygon) && judgeConfig.checker) {
        try {
          checkerFileId = await this.compileJudgeProgram(dataDir, judgeConfig.checker, "checker");
        } catch (error) {
          if (polygon) throw error;
          return {
            verdict: "SYSTEM_ERROR",
            timeUsed: 0,
            memoryUsed: 0,
            errorMessage: error instanceof Error ? error.message : "Checker compile failed",
            passedTests: 0,
            totalTests: cases.length,
          };
        }
      }

      if ((isInteractive || polygon?.interactor_runs.length) && judgeConfig.interactor) {
        try {
          interactorFileId = await this.compileJudgeProgram(dataDir, judgeConfig.interactor, "interactor");
        } catch (error) {
          if (polygon) throw error;
          return {
            verdict: "SYSTEM_ERROR",
            timeUsed: 0,
            memoryUsed: 0,
            errorMessage: error instanceof Error ? error.message : "Interactor compile failed",
            passedTests: 0,
            totalTests: cases.length,
          };
        }
      }

      let finalVerdict: TerminalVerdict = "ACCEPTED";
      let maxTime = 0;
      let maxMemory = 0;
      let error = "";
      let passedCount = 0;

      const { timeLimit, memoryLimit } = getLanguageLimits(problem, language);
      const runLimits = this.runLimits(timeLimit);

      for (let i = 0; i < cases.length; i++) {
        // Stream one test case at a time from local SSD cache to keep peak RAM bounded.
        const testCase = await this.readSingleTestCase(dataDir, problem.type, cases[i]);
        let res: { status?: string; time?: number; runTime?: number; memory?: number };

        if (isCommunication || polygon) {
          const result = await this.runProblemProtocolCase({
            problem,
            language,
            code,
            sample: { input: testCase.in, output: testCase.out },
            langConfig,
            executableFileId,
            communicatorFileId,
            checkerFileId,
            interactorFileId,
          });
          finalVerdict = result.verdict;
          error = result.message;
          res = { time: result.timeUsedMs * 1_000_000, memory: result.memoryUsedKb * 1024 };
        } else if (isInteractive) {
          const judgeLimits = this.runLimits(10_000_000_000);
          const runResults = await this.client.run({
            cmd: [
              {
                args: langConfig.runCmd,
                env: STANDARD_ENV,
                files: [null, null, { name: "stderr", max: 10_485_760 }],
                ...runLimits,
                memoryLimit,
                procLimit: 50,
                stackLimit: this.stackSizeBytes,
                copyIn: buildProgramCopyIn({ executableFileId, langConfig, code }),
              },
              {
                args: ["./interactor", "input.in", "output.xml"],
                env: ["PATH=/usr/bin:/bin"],
                files: [null, null, { name: "stderr", max: 10_485_760 }],
                ...judgeLimits,
                clockLimit: Math.max(runLimits.clockLimit, judgeLimits.clockLimit),
                memoryLimit: 512 * 1024 * 1024,
                procLimit: 50,
                copyIn: {
                  interactor: { fileId: interactorFileId },
                  "input.in": { content: testCase.in },
                },
              },
            ],
            pipeMapping: [
              { in: { index: 0, fd: 1 }, out: { index: 1, fd: 0 } },
              { in: { index: 1, fd: 1 }, out: { index: 0, fd: 0 } },
            ],
          });

          const userRes = runResults[0];
          const interactorRes = runResults[1];
          res = userRes;

          const timeoutFailure = getTimeLimitFailure(userRes, runLimits);
          if (timeoutFailure) {
            finalVerdict = timeoutFailure.verdict;
            error = timeoutFailure.message;
          } else if (userRes.status === "Memory Limit Exceeded") {
            finalVerdict = userRes.memory > memoryLimit ? "MEMORY_LIMIT_EXCEEDED" : "RUNTIME_ERROR";
          } else if (!["Accepted", "Nonzero Exit Status"].includes(interactorRes.status)) {
            finalVerdict = "SYSTEM_ERROR";
            error = `Interactor failed: ${interactorRes.status}`;
          } else if (userRes.status === "Internal Error" || userRes.status === "File Error") {
            finalVerdict = "SYSTEM_ERROR";
            error = userRes.error || userRes.status;
          } else if (interactorRes.exitStatus !== 0) {
            finalVerdict = "WRONG_ANSWER";
            error = interactorRes.files?.stderr || "Interactive check failed";
          } else if (userRes.status !== "Accepted") {
            finalVerdict = "RUNTIME_ERROR";
            error = userRes.files?.stderr || "Runtime Error";
          }
        } else {
          const runResults = await this.client.run({
            cmd: [
              {
                args: langConfig.runCmd,
                env: STANDARD_ENV,
                files: [
                  { content: testCase.in },
                  { name: "stdout", max: 10_485_760 },
                  { name: "stderr", max: 10_485_760 },
                ],
                ...runLimits,
                memoryLimit,
                procLimit: 50,
                stackLimit: this.stackSizeBytes,
                copyIn: buildProgramCopyIn({ executableFileId, langConfig, code }),
              },
            ],
          });
          const runRes = runResults[0];
          res = runRes;

          const timeoutFailure = getTimeLimitFailure(runRes, runLimits);
          if (timeoutFailure || runRes.status !== "Accepted") {
            if (timeoutFailure) {
              finalVerdict = timeoutFailure.verdict;
            } else if (runRes.status === "Memory Limit Exceeded") {
              finalVerdict = "MEMORY_LIMIT_EXCEEDED";
            } else if (runRes.status === "Internal Error" || runRes.status === "File Error") {
              finalVerdict = "SYSTEM_ERROR";
            } else {
              finalVerdict = "RUNTIME_ERROR";
            }
            error = timeoutFailure?.message || runRes.error || runRes.files?.stderr || "";
          } else {
            const userOutput = runRes.files?.stdout || "";
            if (isSpj) {
              const checkerRes = await this.client.run({
                cmd: [
                  {
                    args: ["./checker", "input.in", "user.out", "answer.out"],
                    env: ["PATH=/usr/bin:/bin"],
                    files: [
                      { content: "", name: "stdout", max: 10_485_760 },
                      { content: "", name: "stderr", max: 10_485_760 },
                    ],
                    ...this.runLimits(10_000_000_000),
                    memoryLimit: 512 * 1024 * 1024,
                    procLimit: 50,
                    copyIn: {
                      checker: { fileId: checkerFileId },
                      "input.in": { content: testCase.in },
                      "user.out": { content: userOutput },
                      "answer.out": { content: testCase.out },
                    },
                  },
                ],
              });
              const chkResult = checkerRes[0];
              if (!["Accepted", "Nonzero Exit Status"].includes(chkResult.status)) {
                finalVerdict = "SYSTEM_ERROR";
                error = `Checker failed: ${chkResult.status}`;
              } else if (chkResult.exitStatus !== 0) {
                finalVerdict = "WRONG_ANSWER";
              }
            } else {
              if (cleanOutput(userOutput) !== cleanOutput(testCase.out)) {
                finalVerdict = "WRONG_ANSWER";
              }
            }
          }
        }

        const timeMs = Number.isFinite(res.time) ? Math.max(0, Math.floor((res.time as number) / 1_000_000)) : 0;
        const memoryKB = Number.isFinite(res.memory) ? Math.max(0, Math.floor((res.memory as number) / 1024)) : 0;
        maxTime = Math.max(maxTime, timeMs);
        maxMemory = Math.max(maxMemory, memoryKB);

        if (finalVerdict !== "ACCEPTED") {
          if (finalVerdict === "TIME_LIMIT_EXCEEDED" || finalVerdict === "SYSTEM_ERROR") {
            console.warn("Judge execution diagnostic", {
              submissionId,
              testCase: i + 1,
              language,
              verdict: finalVerdict,
              status: res.status,
              cpuTimeNs: res.time,
              elapsedTimeNs: res.runTime,
              ...runLimits,
              message: error,
            });
          }
          await reportProgress({
            verdict: finalVerdict,
            passedTests: i,
            totalTests: cases.length,
            finished: false,
          });
          break;
        }

        passedCount++;
        await reportProgress({
          verdict: "JUDGING",
          passedTests: i + 1,
          totalTests: cases.length,
          finished: false,
        });
      }

      await reportProgress({
        verdict: finalVerdict,
        passedTests: passedCount,
        totalTests: cases.length,
        finished: true,
      });

      return {
        verdict: finalVerdict,
        timeUsed: maxTime,
        memoryUsed: maxMemory,
        errorMessage: error,
        passedTests: passedCount,
        totalTests: cases.length,
      };
    } catch (err) {
      const errorObj = err as Error;
      const isProtocolProblem = problem.type === "communication" || !!problem.judgeConfig?.polygon;
      return {
        verdict: "SYSTEM_ERROR",
        timeUsed: 0,
        memoryUsed: 0,
        errorMessage: isProtocolProblem
          ? "Problem judge failed. Please contact the problem setter."
          : errorObj.message || "Unknown System Error",
        passedTests: 0,
        totalTests: problem.judgeConfig?.cases?.length ?? 0,
      };
    } finally {
      await Promise.all(
        [executableFileId, checkerFileId, interactorFileId, communicatorFileId]
          .filter(Boolean)
          .map((id) => this.client.deleteFile(id)),
      );
    }
  }
}
