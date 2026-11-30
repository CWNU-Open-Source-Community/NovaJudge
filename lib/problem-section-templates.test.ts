import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultProblemSections } from "./problem-section-templates";

test("standard, SPJ, and interactive problems default to Chinese section titles", () => {
  for (const type of ["default", "spj", "interactive"]) {
    assert.deepEqual(createDefaultProblemSections(type), [
      { title: "题目描述", content: "" },
      { title: "输入格式", content: "" },
      { title: "输出格式", content: "" },
    ]);
  }
});

test("communication problems default to Chinese section titles with prefilled content", () => {
  const sections = createDefaultProblemSections("communication");
  assert.deepEqual(
    sections.map((section) => section.title),
    ["题目描述", "第一次运行", "输入格式", "输出格式", "第二次运行", "输入格式", "输出格式"],
  );
  assert.ok(sections.every((section) => section.content.trim().length > 0));
});

test("createDefaultProblemSections returns fresh copies on every call", () => {
  const first = createDefaultProblemSections("default");
  first[0].title = "已修改";
  first[0].content = "内容";

  assert.deepEqual(createDefaultProblemSections("default")[0], {
    title: "题目描述",
    content: "",
  });
});
