# 剪贴板 Markdown 处理调研

## 范围

对比开源剪贴板管理器公开的 Markdown 行为，并核对 Windows HTML 剪贴板格式与 Web Clipboard API。项目间功能声明和平台实现不同，以下结论只适用于对应来源。

## 项目行为

| 项目                        | 专用格式与识别                                                                                                                                                                                                      | 预览与安全处理                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CopyQ（Windows 等桌面平台） | Markdown 以普通文本形式进入；官方 display command 示例调用外部 `marked`，成功后将结果作为 `text/html` 仅用于显示。另一个官方命令仓库提供基于若干文本特征的候选识别，属于启发式，不能确认任意纯文本是否为 Markdown。 | 通过 display command 将 HTML 加入展示数据，原条目不持久化更改。示例没有显示 HTML 净化；不据此推断 CopyQ 所有配置均不安全。来源：[display commands](https://github.com/hluk/CopyQ/blob/master/docs/commands-display.rst#L3-L29)（L3-L29）；[render-markdown.ini](https://github.com/hluk/copyq-commands/blob/master/commands/render-markdown.ini#L1-L69)（L1-L69）。                                                                                                                                                                                                                                            |
| PasteBar（Windows、macOS）  | README 声明 Markdown 支持用于 notes 和 descriptions，也声明支持文本、链接及代码片段；没有证据表明普通剪贴板文本会自动按 Markdown 识别。                                                                             | README 未说明剪贴板 Markdown 预览及 HTML 清理链路。其依赖清单出现 `marked`、`dompurify` 也不足以证明它们用于每种剪贴板预览路径。来源：[README.md](https://github.com/PasteBar/PasteBarApp/blob/main/README.md)（“Smart Features”，约 L72-L80）；[package.json](https://github.com/PasteBar/PasteBarApp/blob/main/package.json)（依赖清单）。                                                                                                                                                                                                                                                                   |
| Maccy（macOS）              | 源码保存 `.string`、`.html`、`.rtf` 等 pasteboard 表示，没有 Markdown 渲染/识别链路。                                                                                                                               | `HistoryItem` 从纯文本、RTF 或 HTML 提取可预览文本；源码路径使用 `NSAttributedString` 解析 HTML。所查路径未显示 Markdown 渲染器或显式 HTML sanitizer。该观察仅限这些源码路径，不能替代 macOS 系统解析器的安全保证分析。来源：[Clipboard.swift](https://github.com/p0deje/Maccy/blob/master/Maccy/Clipboard.swift#L12-L31)（pasteboard 类型，L12-L31）、[#L200-L249](https://github.com/p0deje/Maccy/blob/master/Maccy/Clipboard.swift#L200-L249)（`richText`）；[HistoryItem.swift](https://github.com/p0deje/Maccy/blob/master/Maccy/Models/HistoryItem.swift#L98-L158)（`previewableText`、HTML/RTF 属性）。 |

## 格式与安全边界

- Windows 的 `CF_HTML`（注册名 `HTML Format`）是 UTF-8 HTML 片段及可选上下文，带 `StartHTML`、`StartFragment` 等字节偏移；它标识 HTML 表示，不是 Markdown 专用格式。复制应用可能同时给出 HTML 与纯文本回退。来源：[Microsoft HTML Clipboard Format](https://learn.microsoft.com/en-us/windows/win32/dataxchg/html-clipboard-format)（Description、Description Headers and Offsets）。
- W3C Clipboard API 把剪贴板建模为多个表示；Web API 的常见类型含 `text/plain` 和 `text/html`，自定义类型需按其 API 规则处理。其“HTML paste event”算法会解析 HTML 并处理相对 URL，但这不等于任意桌面管理器可将 HTML 当可信内容直接渲染。来源：[W3C Clipboard API and events](https://www.w3.org/TR/clipboard-apis/)（§4、§6.4、§10.1 及 “process an HTML paste event”；当前文档为 Working Draft）。
- IETF 已注册 `text/markdown` 媒体类型（RFC 7763），但它不是 Windows 预定义剪贴板格式。Windows 应用可以通过注册自定义剪贴板格式交换 Markdown，实际是否提供取决于来源应用；当前 RecoPaste 只读取 `text/plain`、HTML 和 RTF 表示，没有读取自定义 Markdown 格式。来源：[RFC 7763](https://www.rfc-editor.org/rfc/rfc7763)（§1–2）；[Windows 标准剪贴板格式](https://learn.microsoft.com/en-us/windows/win32/dataxchg/standard-clipboard-formats)；[Windows 注册剪贴板格式](https://learn.microsoft.com/en-us/windows/win32/dataxchg/clipboard-formats)。
- 若来源只提供 `text/plain`，不能从格式元数据确认它是 Markdown；若来源提供 `text/markdown` 自定义格式，未来可显式读取并优先标记。增加 Markdown 预览时，也可把解析作为可选择的解释视图，不应仅凭少量符号把所有纯文本静默分类为 Markdown。CopyQ 命令的 `##`、`](` 等规则只是单项目启发式证据。
- 将 Markdown 转 HTML 会引入 HTML/XSS 面。原始 HTML、`javascript:` 等危险 URL、事件属性以及远程图片/资源请求都需明确策略；普通 React/WebView HTML 渲染不构成净化。若展示富文本，应使用成熟 sanitizer、限制标签/属性/URL 协议，并考虑禁止外链资源加载。上表中 CopyQ 示例没有给出净化步骤；PasteBar 依赖声明本身也不足以确认净化覆盖范围。

## 对 RecoPaste 的适用建议

- 维持 Rust 侧按系统表示捕获的职责。当前读取逻辑要求 HTML/RTF 同时有非空纯文本 fallback（[`read.rs`](../../src-tauri/src/clipboard/read.rs#L190-L200)）；Windows HTML 可按 `CF_HTML` 解析其片段边界，存储原 HTML 与纯文本回退时不要把 HTML 误认为 Markdown。
- 可将 Markdown 预览作为前端显式切换的渲染模式，原始文本始终保留并可复制；默认继续以纯文本展示，除非产品明确采用 Markdown 默认渲染。自动候选识别可提示用户，但不要改变保存内容或无提示改写剪贴板。
- 复用 React/WebView 的 Markdown 渲染能力时，在进入 DOM 前净化最终 HTML；禁用原始 HTML或经过严格清理，并限制链接协议、外链图片和资源请求。HTML/RTF/Markdown 预览分别测试畸形输入、危险 URL、超长内容和纯文本回退。项目的 DOMPurify 要求见 [`AGENTS.md`](../../AGENTS.md#L138-L141)。

## 结论

调研到的剪贴板管理器没有呈现统一的 Markdown 专用剪贴板格式：CopyQ 展示了可选的按需转换与启发式识别；PasteBar 的 Markdown 声明针对 notes/descriptions；Maccy 保留 macOS 富文本格式并提取预览文本。RecoPaste 可将“原始剪贴板表示”“纯文本 fallback”“可选 Markdown 解释预览”分开建模，并把最终 HTML 净化作为预览必经步骤。
