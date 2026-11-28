export const JUDGE_VERDICTS = [
  "PENDING",
  "JUDGING",
  "ACCEPTED",
  "WRONG_ANSWER",
  "TIME_LIMIT_EXCEEDED",
  "MEMORY_LIMIT_EXCEEDED",
  "RUNTIME_ERROR",
  "COMPILE_ERROR",
  "PRESENTATION_ERROR",
  "SYSTEM_ERROR",
] as const;

export type JudgeVerdict = (typeof JUDGE_VERDICTS)[number];

export const TERMINAL_VERDICTS = [
  "ACCEPTED",
  "WRONG_ANSWER",
  "TIME_LIMIT_EXCEEDED",
  "MEMORY_LIMIT_EXCEEDED",
  "RUNTIME_ERROR",
  "COMPILE_ERROR",
  "PRESENTATION_ERROR",
  "SYSTEM_ERROR",
] as const;

export type TerminalVerdict = (typeof TERMINAL_VERDICTS)[number];

export type SampleDebugVerdict =
  | "AC"
  | "WA"
  | "PE"
  | "TLE"
  | "MLE"
  | "RE"
  | "CE"
  | "SE";

export function isTerminalVerdict(value: unknown): value is TerminalVerdict {
  return typeof value === "string" && (TERMINAL_VERDICTS as readonly string[]).includes(value);
}

export function isJudgeVerdict(value: unknown): value is JudgeVerdict {
  return typeof value === "string" && (JUDGE_VERDICTS as readonly string[]).includes(value);
}
