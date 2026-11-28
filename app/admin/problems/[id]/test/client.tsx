"use client";

import { useAdminLocale } from "@/components/admin/useAdminLocale";

import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import { adminSubmit, debugAllSamples } from "./actions";
import {
  PlayIcon,
  CheckCircleIcon,
  BeakerIcon,
  ChevronUpIcon,
  ChevronDownIcon,
} from "@heroicons/react/24/solid";
import CodeBlock from "@/components/CodeBlock";
import CodeEditor from "@/components/CodeEditor";
import CommunicationSample from "@/components/CommunicationSample";
import { getCommunicationSampleDisplay, type ProblemSample } from "@/lib/problem-samples";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import "katex/dist/katex.min.css";
import type {
  DebugAllSamplesResult,
  SampleDebugResult,
  SampleDebugVerdict,
} from "@/lib/judge-protocol";

const SectionTitle = ({ children }: { children: React.ReactNode }) => (
  <h3 className="text-lg font-bold text-blue-800 border-l-4 border-blue-600 pl-3 mb-3 font-serif tracking-wide">
    {children}
  </h3>
);

interface Section {
  title: string;
  content: string;
}

interface ProblemDetail {
  id: number;
  title: string;
  type: string;
  defaultTimeLimit: number;
  defaultMemoryLimit: number;
  sections: Section[];
  samples: ProblemSample[];
  hint: string;
}

const VERDICT_STYLES: Record<
  SampleDebugVerdict,
  { label: string; className: string }
> = {
  AC: { label: "AC", className: "text-green-700 bg-green-50 border-green-200" },
  WA: { label: "WA", className: "text-red-700 bg-red-50 border-red-200" },
  PE: { label: "PE", className: "text-amber-700 bg-amber-50 border-amber-200" },
  TLE: {
    label: "TLE",
    className: "text-orange-700 bg-orange-50 border-orange-200",
  },
  MLE: {
    label: "MLE",
    className: "text-orange-700 bg-orange-50 border-orange-200",
  },
  RE: {
    label: "RE",
    className: "text-purple-700 bg-purple-50 border-purple-200",
  },
  CE: {
    label: "CE",
    className: "text-yellow-700 bg-yellow-50 border-yellow-200",
  },
  SE: { label: "SE", className: "text-gray-700 bg-gray-100 border-gray-200" },
};

function ResultCard({
  result,
  isCommunication,
}: {
  result: SampleDebugResult;
  isCommunication: boolean;
}) {
  const { t } = useAdminLocale();
  const verdictStyle = VERDICT_STYLES[result.verdict];

  return (
    <div className="border border-gray-200 rounded-lg overflow-hidden bg-white">
      <div className="px-4 py-3 border-b bg-gray-50 flex flex-wrap items-center gap-3 justify-between">
        <div className="flex items-center gap-3">
          <span className="text-sm font-semibold text-gray-800">
            {t("Sample", "样例")} {result.sampleIndex}
          </span>
          <span
            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-bold ${verdictStyle.className}`}
          >
            {verdictStyle.label}
          </span>
        </div>
        <div className="text-xs text-gray-500 flex items-center gap-3">
          <span>{t("Time:", "耗时：")} {result.timeUsedMs ?? "-"} ms</span>
          <span>{t("Memory:", "内存：")} {result.memoryUsedKb ?? "-"} KB</span>
        </div>
      </div>

      <div className="p-4 space-y-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">
            {isCommunication ? t("Actual first-run input", "第一轮实际输入") : t("Input", "输入")}
          </p>
          <CodeBlock code={result.input} />
        </div>
        {(!isCommunication || result.expectedOutput) && <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">
            {isCommunication ? t("Reference answer (admins only)", "裁判参考答案（仅管理员可见）") : t("Expected Output", "预期输出")}
          </p>
          <CodeBlock code={result.expectedOutput} />
        </div>}
        {isCommunication && result.communication && (
          <details className="rounded border border-blue-200 bg-blue-50 p-3">
            <summary className="cursor-pointer text-sm font-semibold text-blue-900">
              {t("Communication trace", "实际通信过程")}
            </summary>
            <div className="mt-3 space-y-4">
              <p className="text-xs text-gray-600">
                {t("First run:", "第一轮：")} {result.communication.firstTimeUsedMs} ms
                {" · "}
                {t("Second run:", "第二轮：")} {result.communication.secondTimeUsedMs} ms
              </p>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">
                  {t("Actual first-run output", "第一轮实际输出")}
                </p>
                <CodeBlock code={result.communication.firstOutput} />
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">
                  {t("Second-run input from the judge", "裁判生成的第二轮实际输入")}
                </p>
                <CodeBlock code={result.communication.secondInput} />
              </div>
            </div>
          </details>
        )}
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">
            {isCommunication ? t("Actual second-run output", "第二轮实际输出") : t("Actual Output", "实际输出")}
          </p>
          <CodeBlock code={result.actualOutput} />
        </div>
        {result.message && (
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">
              {isCommunication ? t("Judge Verdict / Diagnostics", "判题结果与诊断") : t("Message", "消息")}
            </p>
            <CodeBlock code={result.message} />
          </div>
        )}
      </div>
    </div>
  );
}

export default function TestInterface({ problem }: { problem: ProblemDetail }) {
  const { t } = useAdminLocale();
  const isCommunication = problem.type === "communication";
  const [code, setCode] = useState("");
  const [language, setLanguage] = useState("cpp");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDebugging, setIsDebugging] = useState(false);
  const [lastId, setLastId] = useState<string | null>(null);
  const [isLoaded, setIsLoaded] = useState(false);
  const [debugResult, setDebugResult] = useState<DebugAllSamplesResult | null>(
    null,
  );
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const router = useRouter();

  useEffect(() => {
    const cacheKey = `xcpc_admin_p${problem.id}_code`;
    const langKey = `xcpc_admin_p${problem.id}_lang`;

    const savedCode = localStorage.getItem(cacheKey);
    const savedLang = localStorage.getItem(langKey);

    if (savedCode !== null) setCode(savedCode);
    if (savedLang !== null) setLanguage(savedLang);

    setIsLoaded(true);
  }, [problem.id]);

  useEffect(() => {
    if (!isLoaded) return;

    const timer = setTimeout(() => {
      localStorage.setItem(`xcpc_admin_p${problem.id}_code`, code);
      localStorage.setItem(`xcpc_admin_p${problem.id}_lang`, language);
    }, 500);

    return () => clearTimeout(timer);
  }, [code, language, problem.id, isLoaded]);

  const handleSubmit = async () => {
    if (!code.trim()) {
      toast.error(t("Code cannot be empty", "请输入代码"));
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await adminSubmit(problem.id, code, language);
      if (res.error) {
        toast.error(res.error);
        return;
      }
      if (res.success) {
        setLastId(res.submissionId);
        toast.success(t("Submitted successfully!", "提交成功"));
        router.push("/admin/submissions");
      }
    } catch (e) {
      toast.error(t("Submission failed", "提交失败"), { description: String(e) });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDebug = async () => {
    if (!code.trim()) {
      toast.error(t("Code cannot be empty", "请输入代码"));
      return;
    }

    setIsDebugging(true);
    try {
      const res = await debugAllSamples(problem.id, code, language);
      if (res.error) {
        toast.error(res.error);
        return;
      }
      if (res.success) {
        setDebugResult(res.data);
        setIsDrawerOpen(true);
        if (res.data.compile.ok) {
          if (res.data.summary.total === 0) {
            toast.message(res.data.message || t("No samples available", "暂无可调试的样例"));
          } else {
            toast.success(
              t(`Debugging finished. ${res.data.summary.passed}/${res.data.summary.total} passed.`, `调试完成，${res.data.summary.passed}/${res.data.summary.total} 个样例通过。`),
            );
          }
        } else {
          toast.error(res.data.compile.message || t("Debug failed", "调试失败"));
        }
      }
    } catch (e) {
      toast.error(t("Debug failed", "调试失败"), { description: String(e) });
    } finally {
      setIsDebugging(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-4 xl:h-[calc(100dvh-7.75rem)] xl:flex-row">
      <div className="admin-card relative min-h-0 flex-1 overflow-y-auto">
        <div className="p-4 sm:p-6 xl:absolute xl:inset-0 xl:overflow-y-auto">
          <h1 className="text-3xl font-serif font-bold text-gray-900 mb-8 text-center border-b pb-4">
            {problem.title}
          </h1>

          {isCommunication && (
            <div className="mb-6 space-y-2 rounded border border-blue-200 bg-blue-50 p-4 text-sm text-blue-900">
              <p className="font-semibold">{t("Communication (Run twice)", "两轮通信题")}</p>
              <p>
                {t("The same program runs twice with separate time and memory limits and no shared memory or files. Follow the statement for the permitted message and each run's input and output.", "同一份程序在独立环境中运行两次，分别计算时间和内存。消息限制和每轮输入输出以题面为准。")}
              </p>
              <p>
                {t("Debugging follows the judge configuration, using actual output to prepare the next input and check the result. Polygon imports use the test cases marked as samples. The statement shows the public examples.", "每轮的输入输出与交互方式以题面为准。调试按题目的裁判配置执行两轮程序， 使用实际输出生成下一轮输入，并检查最终结果。Polygon 导入题使用包内标记的样例测试； 公开对话和两轮示例保留在题面中。")}
              </p>
            </div>
          )}

          <div className="space-y-8">
            {problem.sections.map((section: Section, index: number) => (
              <div key={`section-${index}`}>
                <SectionTitle>{section.title}</SectionTitle>
                <article className="prose prose-sm md:prose-base max-w-none prose-headings:font-bold prose-a:text-blue-600 prose-pre:bg-gray-100 prose-pre:text-gray-800">
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm, remarkMath]}
                    rehypePlugins={[rehypeKatex, rehypeRaw]}
                  >
                    {section.content}
                  </ReactMarkdown>
                </article>
              </div>
            ))}
            {problem.samples.map((sample: ProblemSample, index: number) => {
              const suffix = problem.samples.length > 1 ? ` ${index + 1}` : "";

              if (isCommunication) {
                return (
                  <div key={`sample-${index}`} className="space-y-4">
                    <CommunicationSample
                      {...getCommunicationSampleDisplay(sample)}
                      index={problem.samples.length > 1 ? index + 1 : undefined}
                    />
                    {sample.output && (
                      <details className="rounded border border-gray-200 bg-gray-50 p-3">
                        <summary className="cursor-pointer text-sm font-medium text-gray-600">
                          {t("Reference answer (admins only)", "裁判参考答案（仅管理员可见）")}
                        </summary>
                        <div className="mt-3"><CodeBlock code={sample.output} /></div>
                      </details>
                    )}
                  </div>
                );
              }

              return (
                <div key={`sample-${index}`} className="grid grid-cols-1 gap-6">
                  <div>
                    <SectionTitle>
                      {t("Sample Input", "样例输入")}
                      {suffix}
                    </SectionTitle>
                    <CodeBlock code={sample.input} />
                  </div>
                  <div>
                    <SectionTitle>
                      {t("Sample Output", "样例输出")}
                      {suffix}
                    </SectionTitle>
                    <CodeBlock code={sample.output} />
                  </div>
                </div>
              );
            })}
            {problem.hint && (
              <div>
                <SectionTitle>{t("Hint", "提示")}</SectionTitle>
                <article className="prose prose-sm md:prose-base max-w-none">
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm, remarkMath]}
                    rehypePlugins={[rehypeKatex, rehypeRaw]}
                  >
                    {problem.hint}
                  </ReactMarkdown>
                </article>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="admin-card flex min-h-[32rem] min-w-0 flex-1 flex-col overflow-hidden xl:min-h-0">
        <div className="bg-gray-50 border-b px-4 py-2 flex flex-wrap justify-between items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="font-bold text-gray-700">{t("Code Editor", "代码编辑器")}</span>
            <select
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              className="text-sm border-gray-300 rounded shadow-sm py-1 px-2"
            >
              <option value="c">C</option>
              <option value="cpp">C++</option>
              <option value="java">Java</option>
              <option value="pypy3">PyPy3</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handleDebug}
              disabled={isDebugging}
              className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-1.5 rounded text-sm font-bold flex items-center gap-2 transition-colors disabled:opacity-50"
            >
              {isDebugging ? (
                t("Debugging...", "正在调试…")
              ) : (
                <>
                  <BeakerIcon className="w-4 h-4" /> {t("Debug All Samples", "调试全部样例")}
                </>
              )}
            </button>
            <button
              onClick={handleSubmit}
              disabled={isSubmitting}
              className="bg-green-600 hover:bg-green-700 text-white px-4 py-1.5 rounded text-sm font-bold flex items-center gap-2 transition-colors disabled:opacity-50"
            >
              {isSubmitting ? (
                t("Submitting...", "正在提交…")
              ) : (
                <>
                  <PlayIcon className="w-4 h-4" /> {t("Submit", "提交")}
                </>
              )}
            </button>
          </div>
        </div>

        <div className="relative min-h-72 flex-1 bg-white xl:min-h-0">
          <div
            className={`absolute inset-x-0 top-0 p-3 transition-[bottom] duration-300 ease-out ${
              isDrawerOpen ? "bottom-88 md:bottom-96" : "bottom-14"
            }`}
          >
            <CodeEditor
              value={code}
              language={language}
              onChange={setCode}
              height="100%"
            />
          </div>

          <div
            className={`absolute inset-x-0 bottom-0 z-10 border-t border-gray-200 bg-gray-50/95 backdrop-blur transition-transform duration-300 ease-out ${
              isDrawerOpen ? "translate-y-0" : "translate-y-[calc(100%-3.5rem)]"
            }`}
          >
            <button
              type="button"
              onClick={() => setIsDrawerOpen((open) => !open)}
              className="w-full px-4 py-3 border-b border-gray-200 bg-white/90 hover:bg-white transition-colors"
            >
              <div className="mx-auto mb-2 h-1.5 w-14 rounded-full bg-gray-300" />
              <div className="flex items-center justify-between gap-3">
                <div className="text-left">
                  <h2 className="text-sm font-bold text-gray-800">
                    {t("Sample Debug Results", "样例调试结果")}
                  </h2>
                  <p className="text-xs text-gray-500 mt-1">
                    {t("Click to", "点击")} {isDrawerOpen ? t("hide", "隐藏") : t("show", "显示")} {t("per-sample outputs and verdicts.", "每个样例的输出和结果。")}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  {debugResult && debugResult.compile.ok && (
                    <div className="text-sm font-semibold text-gray-700">
                      {t("Passed", "通过")} {debugResult.summary.passed}/
                      {debugResult.summary.total}
                    </div>
                  )}
                  {isDrawerOpen ? (
                    <ChevronDownIcon className="w-5 h-5 text-gray-500" />
                  ) : (
                    <ChevronUpIcon className="w-5 h-5 text-gray-500" />
                  )}
                </div>
              </div>
            </button>

            <div className="h-88 overflow-y-auto p-4 md:h-96">
              <div className="space-y-4">
                {!debugResult && (
                  <div className="border border-dashed border-gray-300 rounded-lg bg-white px-4 py-8 text-center text-sm text-gray-500">
                    {t("Click", "点击")}{" "}
                    <span className="font-semibold">{t("Debug All Samples", "调试全部样例")}</span> {t("to see per-sample outputs and verdicts here.", "后可查看每个样例的输出和结果。")}
                  </div>
                )}

                {debugResult && !debugResult.compile.ok && (
                  <div className="border border-red-200 bg-red-50 rounded-lg p-4">
                    <p className="text-sm font-semibold text-red-700 mb-2">
                      {t("Compile / Debug Error", "编译或调试错误")}
                    </p>
                    <CodeBlock
                      code={debugResult.compile.message || "Unknown error"}
                    />
                  </div>
                )}

                {debugResult?.compile.ok && debugResult.message && (
                  <div className="border border-gray-200 bg-white rounded-lg px-4 py-3 text-sm text-gray-600">
                    {debugResult.message}
                  </div>
                )}

                {debugResult?.compile.ok &&
                  debugResult.results.map((result) => (
                    <ResultCard
                      key={result.sampleIndex}
                      result={result}
                      isCommunication={isCommunication}
                    />
                  ))}
              </div>
            </div>
          </div>
        </div>

        {lastId && (
          <div className="bg-green-50 text-green-700 text-xs px-4 py-2 border-t border-green-100 flex items-center">
            <CheckCircleIcon className="w-4 h-4 mr-1" />
            {t("Last Submission:", "最近提交：")} {lastId} {t("(Check Global Submissions for result)", "（可在全站提交记录查看结果）")}
          </div>
        )}
      </div>
    </div>
  );
}
