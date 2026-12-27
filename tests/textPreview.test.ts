import hljs from "highlight.js/lib/core";
import { marked } from "marked";
import { expect, test, vi } from "vitest";
import { MAX_AUTO_HIGHLIGHT_CHARS } from "@/utils/textPreviewLimits";
import {
  detectTextPreviewMode,
  MAX_RENDERED_PREVIEW_CHARS,
} from "@/utils/textPreviewMode";
import {
  renderCodePreview,
  renderMarkdownPreview,
} from "@/utils/textPreviewRenderer";

/**
 * 只在预期渲染成功的用例中生成 DOM，防止把降级结果隐式转成可见文本。
 */
function markdownDom(text: string) {
  const html = renderMarkdownPreview(text);
  if (typeof html !== "string") throw new Error(html.fallback);

  const result = document.createElement("div");
  result.innerHTML = html;

  return result;
}

test("automatic preview recognizes clear Markdown and multi-line code", () => {
  expect(detectTextPreviewMode("# Notes\n\n- one\n- two")).toBe("markdown");
  expect(detectTextPreviewMode("const value = 1;\nconsole.log(value);")).toBe(
    "code",
  );
  expect(detectTextPreviewMode("hello there")).toBe("plainText");
});

test("Markdown preview sanitizes scripts, event handlers, and unsafe links", () => {
  const html = renderMarkdownPreview(
    '<script>alert(1)</script><input value="spoof">\n\n<a href="javascript:alert(2)" onclick="alert(3)">open</a>\n\n![remote](https://example.com/a.png)',
  );

  expect(html).not.toContain("<script");
  expect(html).not.toContain("onclick");
  expect(html).not.toContain("javascript:");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<input");
  expect(html).toContain("open");
});

test("Markdown 任务列表保留勾选状态，有序列表保留起始编号", () => {
  const result = markdownDom(
    "- [x] 已打包\n- [ ] 待审核\n\n3. 第三\n4. 第四\n\n- 甲\n- 乙",
  );

  expect(result.querySelector("ol")?.start).toBe(3);
  expect(result.querySelectorAll("ul")).toHaveLength(2);
  expect(
    Array.from(result.querySelectorAll("li"), (item) => {
      return item.textContent;
    }),
  ).toEqual(["☑ 已打包", "☐ 待审核", "第三", "第四", "甲", "乙"]);
  expect(
    result.querySelectorAll("ul > li > .preview-task-marker"),
  ).toHaveLength(2);
  expect(result.querySelector("input, button, [tabindex], [role]")).toBeNull();
});

test("带段落和普通项的混合列表只为任务项保留状态符号", () => {
  const result = markdownDom(
    "- [X] 完成\n\n- [ ] **未完成**\n\n- 普通项\n\n0. 从零开始",
  );

  expect(
    result.querySelectorAll("ul > li > p > .preview-task-marker"),
  ).toHaveLength(2);
  expect(
    result.querySelector("ul > li:last-child .preview-task-marker"),
  ).toBeNull();
  expect(result.querySelector("ol")?.start).toBe(0);
  expect(result.querySelector("strong")?.textContent).toBe("未完成");
});

test("列表起点只接受有序列表的有限位十进制数，不能引入输入控件或额外样式", () => {
  const result = markdownDom(
    [
      '<ol start="1a" class="hidden"><li style="display:none">甲</li></ol>',
      '<ol start="1000000000"><li>乙</li></ol>',
      '<ul start="7"><li class="preview-task-marker"><input type="checkbox" checked>丙</li></ul>',
      '<p><span class="preview-task-marker hidden">☐</span></p>',
      '<p><span class="preview-task-marker"><a href="https://example.com">☑</a></span></p>',
    ].join("\n\n"),
  );

  expect(result.textContent).toContain("丙");
  expect(result.querySelector("[start], [style], [class], input")).toBeNull();
});

test("code preview highlights known languages and escapes source markup", () => {
  const html = renderCodePreview('fn main() { println!("hi"); }', "rust");

  expect(html).toContain("hljs-");
  expect(html).not.toContain("<script");
  expect(renderCodePreview("<script>bad()</script>", "unknown")).not.toContain(
    "<script>",
  );
});

test("large input is left unrendered", () => {
  const text = "x".repeat(MAX_RENDERED_PREVIEW_CHARS + 1);

  expect(detectTextPreviewMode(text)).toBe("plainText");
  expect(renderMarkdownPreview(text)).toBe("");
  expect(renderCodePreview(text)).toBe("");
});

test.each([
  "![illustration](https://example.com/assets.png)",
  "<script>source()</script>",
  "<p>&nbsp;<br><span>&#8203;</span></p>",
  "<!-- comment -->\n\n---",
])("清理后没有可见正文时返回空结果供原文回退 %s", (source) => {
  expect(renderMarkdownPreview(source)).toBe("");
});

test("Markdown 只保留正文与网页链接，移除远程媒体、样式和应用布局类", () => {
  const result = markdownDom(
    [
      '<p class="hidden" style="display:none" aria-hidden="true" data-id="1">正文</p>',
      '<audio src="https://example.com/audio"></audio>',
      '<video poster="https://example.com/img"></video>',
      '<a href="file:///temp/readme">文件</a>',
      '<a href="//example.com">相对</a>',
      '<a href="mailto:me@example.com">邮件</a>',
      '<a href="https://example.com/page">网页</a>',
    ].join("\n\n"),
  );
  expect(result.textContent).toContain("正文");
  expect(
    result.querySelector(
      "[class], [style], [aria-hidden], [data-id], audio, video",
    ),
  ).toBeNull();
  expect(result.querySelectorAll("a[href]")).toHaveLength(1);
  expect(result.querySelector("a[href]")?.getAttribute("href")).toBe(
    "https://example.com/page",
  );
});

test.each(["constructor", "__proto__", "unknown"])(
  "围栏标注未知语言 %s 时保留标题和完整代码",
  (language) => {
    const source = "const value = 2;";
    const result = markdownDom(
      ["# 标题", "", `~~~${language}`, source, "~~~"].join("\n"),
    );

    expect(result.querySelector("h1")?.textContent).toBe("标题");
    expect(result.querySelector("pre > code")?.textContent).toBe(source);
  },
);

test("Markdown 排版预算按起始标签估算，临界值内仍展示完整正文", () => {
  const source = `<p>开头${"<br>".repeat(8_191)}末尾</p>`;
  const result = markdownDom(source);

  expect(result.textContent).toBe("开头末尾");
  expect(result.querySelectorAll("br")).toHaveLength(8_191);
  expect(renderMarkdownPreview(`${source}<br>`)).toEqual({
    fallback: "tooComplex",
  });
});

test("自动与已知语言高亮只处理限额以内的完整代码", () => {
  const auto = vi.spyOn(hljs, "highlightAuto");
  const explicit = vi.spyOn(hljs, "highlight");
  try {
    const source = "const value = 1;".padEnd(MAX_AUTO_HIGHLIGHT_CHARS);
    renderCodePreview(source);
    renderCodePreview(`${source}x`);
    expect(auto).toHaveBeenCalledTimes(1);
    expect(auto.mock.calls[0][0]).toBe(source);

    const known = source.repeat(2);
    renderCodePreview(known, "js");
    renderCodePreview(`${known}x`, "js");
    expect(explicit).toHaveBeenCalledTimes(1);
    expect(explicit.mock.calls[0][0]).toBe(known);
    expect(explicit.mock.calls[0][1]).toEqual({ language: "javascript" });
  } finally {
    auto.mockRestore();
    explicit.mockRestore();
  }
});

test("200,000 个 UTF-16 单元的代码完整转义并保留末尾", () => {
  const ending = '\n<img src="https://example.com/img"> &amp; 末尾';
  const source = ending.padStart(MAX_RENDERED_PREVIEW_CHARS, "x");
  const result = document.createElement("div");
  result.innerHTML = renderCodePreview(source);

  expect(result.querySelector("pre > code")?.textContent).toBe(source);
  expect(result.querySelector("span, img")).toBeNull();
});

test("一篇 Markdown 内的围栏共享高亮限额，后续代码块完整保留", () => {
  const source = "const value = 1;".padEnd(MAX_AUTO_HIGHLIGHT_CHARS);
  const ending = "<span>literal &amp; source</span>";
  const blocks = ["~~~", source, "~~~", "", "~~~js", ending, "~~~"];
  const result = markdownDom(blocks.join("\n"));

  const code = result.querySelectorAll("pre > code");
  expect(code).toHaveLength(2);
  expect(code[0].textContent).toBe(source);
  expect(code[1].textContent).toBe(ending);
  expect(code[1].childElementCount).toBe(0);
});

test("大量短围栏只探测有限次语言，下一篇文档单独计算", () => {
  const auto = vi.spyOn(hljs, "highlightAuto");
  try {
    const block = "~~~\nx\n~~~\n\n";
    const result = markdownDom(block.repeat(100));
    expect(result.querySelectorAll("pre > code")).toHaveLength(100);
    const calls = auto.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(100);

    renderMarkdownPreview(block);
    expect(auto).toHaveBeenCalledTimes(calls + 1);
  } finally {
    auto.mockRestore();
  }
});

test("稀疏表格在分配单元格前回退，引用内同样受限，围栏内保持源码", () => {
  const source = `${"a|".repeat(128)}\n${"-|".repeat(128)}\n${"x\n".repeat(128)}`;
  const table = vi.spyOn(marked.Tokenizer.prototype, "table");
  try {
    for (const input of [source, source.replace(/^/gm, "> ")]) {
      expect(renderMarkdownPreview(input)).toEqual({ fallback: "tooComplex" });
      expect(
        table.mock.calls.some(([src]) => {
          return src.startsWith("a|a|");
        }),
      ).toBe(false);
    }
    expect(
      markdownDom(`~~~text\n${source}~~~`).querySelector("code")?.textContent,
    ).toBe(source.trimEnd());
  } finally {
    table.mockRestore();
  }
});

test("Markdown 保留技术占位符、普通表格和自动链接，不创建自定义元素", () => {
  const result = markdownDom(
    [
      "## 使用说明",
      "用户名 <username>，密码 <password>，执行 git checkout <branch>。",
      "<project-name>",
      "A | B\n---|---\n<name> | <https://example.org>",
      "内联代码 `<branch>`",
    ].join("\n\n"),
  );
  expect(result.textContent).toContain(
    "用户名 <username>，密码 <password>，执行 git checkout <branch>。",
  );
  expect(result.textContent).toContain("<project-name>");
  expect(result.querySelector("td")?.textContent).toBe("<name>");
  expect(result.querySelector("a")?.getAttribute("href")).toBe(
    "https://example.org",
  );
  expect(result.querySelector("code")?.textContent).toBe("<branch>");
  expect(
    result.querySelector("username, password, branch, project-name, name"),
  ).toBeNull();
});

test("表头列数不匹配的普通段落不触发表格预算", () => {
  const source = `intro\n${"-|".repeat(128)}\n${"x\n".repeat(128)}`;
  const result = markdownDom(source);

  expect(result.querySelector("table")).toBeNull();
  expect(result.textContent).toContain("intro");
  expect(result.textContent).toContain("x\nx");
});

test.each([
  ["go", "func main() {}"],
  ["java", "public class Hello {}"],
  ["csharp", "public sealed class Service {}"],
])("围栏指定 %s 时使用对应语法且保留完整源码", (language, source) => {
  const result = markdownDom(`~~~${language}\n${source}\n~~~`);
  expect(result.querySelector("code")?.textContent).toBe(source);
  expect(result.querySelector("code .hljs-keyword")).not.toBeNull();
});

test.each([
  ["js", "const MAX_SIZE = 100;", ".hljs-variable.constant_", "MAX_SIZE"],
  ["ts", "const MAX_SIZE = 100;", ".hljs-variable.constant_", "MAX_SIZE"],
  ["ts", "const MAX_SIZE: number = 100;", ".hljs-attr", "MAX_SIZE"],
  ["rs", "fn main() { foo(); }", ".hljs-title.function_.invoke__", "foo"],
])(
  "自动、指定语言和 Markdown 围栏都保留 %s 的复合高亮类",
  (language, source, selector, expected) => {
    for (const hint of [language, null]) {
      const result = document.createElement("div");
      result.innerHTML = renderCodePreview(source, hint);
      expect(result.querySelector(selector)?.textContent, String(hint)).toBe(
        expected,
      );
      expect(result.textContent).toBe(source);
    }
    const fenced = markdownDom([`~~~${language}`, source, "~~~"].join("\n"));
    expect(fenced.querySelector(selector)?.textContent).toBe(expected);
  },
);

test("继承类、语言变量、函数定义和转义序列保留层级", () => {
  const result = markdownDom(
    [
      "~~~js",
      "class Derived extends Base { f(){ return this; } }",
      "~~~",
      "~~~rust",
      "fn main() { let c = '\\n'; }",
      "~~~",
    ].join("\n"),
  );
  expect(
    result.querySelector(".hljs-title.class_.inherited__")?.textContent,
  ).toBe("Base");
  expect(result.querySelector(".hljs-variable.language_")?.textContent).toBe(
    "this",
  );
  expect(
    result.querySelectorAll("code")[1].querySelector(".hljs-title.function_")
      ?.textContent,
  ).toBe("main");
  expect(result.querySelector(".hljs-char.escape_")?.textContent).toBe("\\n");
});

test("高亮类不允许夹带布局类，未知后缀不影响基础颜色", () => {
  const result = markdownDom(
    '<span class="hljs-title function_ invoke__ hidden">foo</span> <span class="hljs-variable future_">值</span> <span class="constant_ hidden">伪造</span>',
  );
  expect(
    Array.from(result.querySelectorAll("span"), (span) => {
      return span.className;
    }),
  ).toEqual(["hljs-title function_ invoke__", "hljs-variable", ""]);
});
