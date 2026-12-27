import { expect, test } from "vitest";
import {
  detectTextPreviewMode,
  MAX_RENDERED_PREVIEW_CHARS,
} from "@/utils/textPreviewMode";

test.each([
  '{"ok":true}',
  '["[网页](https://example.org)", {"count":2}]',
  ' {\r\n  "name": "周报"\r\n} ',
  "<pre>\n# 这里是源代码\n</pre>",
  "<!-- page -->\n<div>\n# 原样展示\n</div>",
  "<!-- 页首 --><!-- 正文 -->\r\n<pre>\r\n# 内容\r\n</pre>\r\n<!-- 页尾 -->",
  "<article>\n# 保留标签\n</article> <!-- page -->",
  '<div class="intro"><b>你好</b></div>',
  '<img src="photo.png" alt="封面">',
  "<!DOCTYPE html>\n<html><body>内容</body></html>",
])("完整 JSON 或 HTML 源码按代码显示，保留标签和字符串 %j", (text) => {
  expect(detectTextPreviewMode(text)).toBe("code");
});

test.each([
  "# 加载配置\ndef load_config(path):\n    return path",
  "# 加载配置\n\ndef load_config(path):\n\n    return path",
  "# 读取路径\n\nimport os\nroot = os.getcwd()\n\n    print(root)",
  "# 读取配置\nfrom pathlib import Path\npath = Path('config')",
  "# 读取配置\nimport os\npath = os.getcwd()",
  "# 读取配置\nimport os\nos.getcwd()",
  "# 当前目录\nimport os as platform\nplatform.path.abspath('.') # 显示路径",
  "# 处理输入\ndef load_config():\n\n    print('ready')",
  "# 解析日期\nimport datetime as dt, os.path\nnow = dt.date.today()",
  "import os\nimport pathlib",
  "import os.path as path  # 当前目录\r\n_folder = path.abspath('.')",
  "import os, sys as system\nx=1",
  '#!/usr/bin/env bash\n# 输出目录\necho "$PWD"',
  "/**\n * 获取设置\n */\nexport const read = () => true;",
  "/**\n * 获取设置\n * 返回主题名称。\n */",
  "const answer = 42;",
  "async function run() { return 42; }",
  'fn main() { println!("hi"); }',
  "select a from users;",
  "select * from users",
  "SELECT name FROM users",
  "SELECT a\nFROM users;",
  'console.log("hello");',
  "import json\nprint(json.dumps(data))",
  "type Options = {\n  enabled: boolean;\n};",
])("明确的单行或多行代码优先于自然语言注释 %j", (text) => {
  expect(detectTextPreviewMode(text)).toBe("code");
});

test.each([
  "尊敬的{name}，您好！\n这是您的联系方式。",
  "Thank you;\nWe will follow up.",
  "请确认时间\n上午 => 下午",
  "return the book\nwhen you can",
  "FROM THE DESK OF\nAlice",
  "Select one from the list below.\nWait for approval.",
  "import your contacts\nFollow the steps below.",
  "import notes",
  "import notes\nFollow the instructions.",
  "import notes\nOpen the link (optional)",
  "import notes\nnotes.example.org",
  "import notes\nnotes.open(",
  "import notes\nstatus == ready",
  "import notes\nA => B",
  "import notes\nstatus = # 待填写",
  "import data as\npath = 1",
  "import os,\npath = 1",
  "{name}",
  "服务价格\n{待确认}",
])("单独的关键字、占位符或标点不构成代码 %j", (text) => {
  expect(detectTextPreviewMode(text)).toBe("plainText");
});

test.each([
  "# 示例\r\n\r\n```ts\r\nconst answer = 42;\r\n```",
  '~~~py\n# 打印信息\nprint("Hello")\n~~~~',
  "````markdown\n```ts\nconst answer = 42;\n```\n````",
  "| 姓名 | 年龄 |\r\n| :--- | ---: |\r\n| 小王 | 18 |",
  "姓名 | 年龄\n:--- | ---:\n小王 | 18",
  "| A\\|B | C |\n|---|---|\n|a|b|",
  "A\\|B | C\n---|---\na|b",
  "A\\\\| B\n---|---\na|b",
  "A\\\\\\|B | C\\|\n---|---\na|b",
  "A\\\\\\\\|B | C\n---|---|---\na|b|c",
  "## 数据\n\n| 名称 | 示例 |\n| --- | --- |\n| 变量 | const a=1; |",
])("成对围栏和列数一致的 GFM 表格保留 Markdown 结构 %j", (text) => {
  expect(detectTextPreviewMode(text)).toBe("markdown");
});

test.each([
  "```js\n未结束",
  "~~~\n普通内容\n```",
  "````txt\n较短的结束符\n```",
  "姓名 | 年龄\n--- | --- | ---",
  "甲 | 乙\n12 | 34",
  "姓名 | 年龄\n--- | 缺失",
  "A\\|B\n---|---\na|b",
  "A | B\n---\\|---\na|b",
  "A\\\\| B\n|---|\na|b",
])("残缺的围栏或表格保留原文 %j", (text) => {
  expect(detectTextPreviewMode(text)).toBe("plainText");
});

test.each([
  "# 周报",
  "  ## 第二节",
  "> 这是一个引用",
  "- 第一项\n- 第二项",
  "1. 标题\r\n2. 目标",
  "- [x] 已完成",
  "请看**下方说明**。",
  "**重要 事项**",
  "__提示__",
  "请看[产品说明](https://example.org/intro)",
  "## 代码示例\n\n    const value = 1;",
  "# Usage\n\n在脚本中运行以下示例。\n\n    const id = 42;\n\n再执行下一步。",
  "# Usage\n在脚本中运行以下示例。\n\n    const id = 42;",
  "<!-- 页首 -->\n# 正文\n<!-- 页尾 -->",
])("中文标题、引用、列表、成对强调和链接按 Markdown 展示 %j", (text) => {
  expect(detectTextPreviewMode(text)).toBe("markdown");
});

test.each([
  "1. 明天上午开会",
  "请处理\n1) 这件事",
  "#\n第二行",
  "-\n未完成的列表",
  "普通话术\n大家好，请查收附件。",
  "我们见面吧！\n>\n下午走",
  "***",
  "____",
  "name__id__data",
  "****未结束",
  "** 这不是加粗 **",
  "[未完成](https://example.org",
  "今天 10:00，确认一下",
  "普通正文 <!-- 备注 --> 仍然保留原文。",
  "<!-- 未闭合\n<div>原文</div>",
  "<div>原文</div>\n<!-- 未闭合",
])("普通话术、孤立编号或不完整的行内标记保留原文 %j", (text) => {
  expect(detectTextPreviewMode(text)).toBe("plainText");
});

test("按完整输入的 UTF-16 长度决定是否自动识别，不截断超长的标题", () => {
  const text = `# ${"📋".repeat(99_999)}`;
  expect(text).toHaveLength(MAX_RENDERED_PREVIEW_CHARS);
  expect(detectTextPreviewMode(text)).toBe("markdown");
  expect(detectTextPreviewMode(`${text}字`)).toBe("plainText");
});

test.each(["[", "{", "\n", "*", "[文字](https://a/"])(
  "大量重复的换行或未闭合符号 %j 保留原文",
  (token) => {
    const count = Math.floor((MAX_RENDERED_PREVIEW_CHARS - 2) / token.length);
    expect(detectTextPreviewMode(`${token.repeat(count)}\nx`)).toBe(
      "plainText",
    );
  },
);

test("连续的 HTML 边缘注释不掩盖源代码，未闭合的注释不触发源码模式", () => {
  const comments = "<!--x-->".repeat(12_000);
  const html = `${comments}<pre>\n# 标题\n</pre>${comments}`;
  const incomplete = `${"<!--".repeat(48_000)}<div>正文</div>`;

  expect(detectTextPreviewMode(html)).toBe("code");
  expect(detectTextPreviewMode(incomplete)).toBe("plainText");
});

test.each([
  "select name from users",
  "select id from users where id = 1",
  "SELECT\n  id, name\nFROM users;",
  "Select u.id, u.name From users u",
  "select u.name from users u where u.id = 1",
  "select count(*) from users;",
  "func main() {\n    fmt.Println(123)\n}",
  "func (s *Server) Serve() error {",
  "public class Hello {\n  public static void main(String[] args) {}\n}",
  "public static void Main(string[] args) {",
  "internal sealed class Service\n{\n}",
  "public async Task<int> ReadAsync() {",
])("常用 SQL、Go、Java 和 C# 声明按代码展示 %j", (text) => {
  expect(detectTextPreviewMode(text)).toBe("code");
});

test.each([
  "SELECT one option from this list.",
  "SELECT one FROM the list",
  "Select one from the list below.",
  "SELECT\n请确认\nFROM someone",
  "we have a public class tomorrow",
  "public class schedule",
  "func main is the entry point",
])("普通说明文字不因关键字进入代码视图 %j", (text) => {
  expect(detectTextPreviewMode(text)).toBe("plainText");
});
