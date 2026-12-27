# RecoPaste 发版指南

[English](./release-verification.md) · [Release CI](../.github/workflows/release.yml)

## 日常开发

维护者默认直接在 `master` 上开发。运行[本地检查](../CONTRIBUTING.zh-CN.md#质量检查)，核对改动后提交。只推送代码时用 `git push --no-follow-tags origin master`，本地版本标签不会随分支推送，也不会触发 PR Check 或 Release CI。

Release CI 会独立执行发版检查，无需先提 PR。首次发版前，先用远端 `master` 演练一次完整构建。

## 只试打包

在 GitHub 的 **Actions → Release CI → Run workflow** 中选择 `master`，将 `tag_name` 留空，保持 `publish` 未勾选。若表单要求填写标签或没有 `publish` 选项，请先确认远端 `master` 已包含新版工作流，不要填入标签尝试。演练检查 `master` 上的一个固定提交，跳过创建草稿和发布两个任务，不创建标签或版本。

发版前，确认 Windows x64 和 ARM64 的原生构建、静默安装、启动检查和 **Verify all eight rehearsal files** 均通过。在 **Artifacts** 中下载两份 `release-verification-<target>`，每份应有安装包、SHA-256 清单、SPDX 清单和 `install-smoke-<target>.md`。两份报告都应显示 `status: passed`，实测存活时间 `observed runtime (ms)` 至少为 `8000`，架构和安装包摘要也应与对应产物一致。

**不要在开发机或自托管 runner 上直接运行 `scripts/release-smoke.mjs`。** 脚本只允许在 GitHub 托管的一次性 Windows runner 上安装。临时安装目录无法隔离快捷方式、卸载注册表项、正式用户数据或 WebView2 缓存。已运行的 RecoPaste 还可能触发单实例限制。本地可以运行 `pnpm check:release`，它使用临时测试数据，不会安装或启动 RecoPaste。

要复查已有标签，可以填写 `tag_name` 并保持 `publish` 未勾选。**推送 `v*` 标签会触发正式发布流程**，试打包请用手动入口。

## 准备版本

1. 在 `master` 上整理[英文日志](../CHANGELOG.md)的 `## Unreleased` 和[中文日志](../CHANGELOG.zh-CN.md)的 `## 未发布`。首次发布使用已整理的 RecoPaste 草稿。以后可运行 `pnpm release:notes`，从 `feat`、`fix`、`perf`、`revert` 提交提取候选条目。请审核用户能看到的变化并补齐翻译。

   脚本按日志从新到旧查找当前提交历史中可达的本地版本标签。标签所指提交的包名、版本号和中英文日志的最新版本标题都要与 RecoPaste 的对应记录一致。其他项目遗留的同名标签会被跳过，但仍会阻止创建同名标签，请保留原标签并先核实来源。

   如果最新标签尚未创建、未拉取或不匹配，脚本会提示实际使用的旧标签，候选条目可能包含已整理过的改动。如果没有匹配的标签，脚本优先显示双语草稿，草稿为空时显示最新已整理的版本说明，不扫描更早的历史。脚本不会拉取或创建标签。
2. 分类标题沿用两份日志中的格式，按需使用新功能、问题修复、性能优化、回退和升级说明。每条用 `- ` 开头，两种语言的分类顺序、条数和对应链接应一致。日志检查只校验结构，译文含义需要人工核对。
3. 先预览。下列命令不会写入文件、提交、打标签或推送。

```powershell
pnpm check:release
pnpm release-beta
pnpm release-rc
pnpm release 0.1.0
```

首次预览 Beta 的默认版本是 `0.1.0-beta.1`。同一预发布渠道的序号依次增加，切到 RC 时从 `rc.1` 开始。已有正式版后，默认递增补丁号。可以显式传入基础版本，如 `pnpm release-beta 0.2.0`，也可使用完整版本，如 `pnpm release 0.2.0-rc.2`。

4. 确认后只选一种方式。`pnpm release-beta --write` 仅更新文件，方便审阅和手动提交。`pnpm release-beta --commit` 会准备文件并创建本地版本提交，要求暂存区为空，工作区仅允许两份日志有未暂存修改。两个命令都不创建标签。正式版和 RC 可使用相同的参数。

   脚本同步 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 中的应用版本，并把双语草稿移到带日期的版本标题下。Tauri 从 `package.json` 读取版本。若使用 `--write`，检查差异后只暂存这五个文件中实际修改的部分，直接在 `master` 上提交。

5. 核对版本提交后，用 `git push --no-follow-tags origin master` 单独推送分支。若只想验证本次版本，运行[打包演练](#只试打包)后即可停在这里。

6. 确认 `HEAD` 指向要发布的版本提交、远端 `master` 已包含该提交，且工作区干净。核对版本后创建本地附注标签。以下以首个 Beta 版为例。

```powershell
pnpm release --check v0.1.0-beta.1
pnpm release --tag
git show --no-patch v0.1.0-beta.1
```

## 公开发布

确认要对外发布后，单独推送已核对的标签，例如 `git push --no-follow-tags origin refs/tags/v0.1.0-beta.1`。本地发版脚本不会推送。手动发布已有标签时，需同时填写 `tag_name` 和勾选 `publish`。标签必须指向远端 `master` 历史中的提交，版本格式限 `vX.Y.Z`、`vX.Y.Z-beta.N` 或 `vX.Y.Z-rc.N`。

1. 工作流锁定提交，校验版本号和精确匹配的双语日志，再运行依赖锁、Biome、TypeScript、前端测试、跨端契约、Rust 格式、Clippy 和 Rust 测试检查。
2. 检查通过后，创建或复用该标签、该提交的草稿。Windows x64 和 ARM64 构建任务只读仓库，各自生成 NSIS 安装包、SHA-256 清单和安装启动报告。两个架构附带同一份 SPDX 源码依赖清单，由检查任务在安装依赖前生成。测试检查安装后的 `RecoPaste.exe` 架构，并要求进程持续运行至少 8 秒。它不覆盖剪贴板交互或旧数据迁移。
3. 两个架构都通过后，发布任务核对八个附件并上传到草稿。脚本先从 GitHub 的版本列表核对附件，再确认标签指向，最后重新读取草稿。两次检查都要求附件名称、上传状态、大小和 SHA-256 全部匹配。正式版成为 Latest，Beta 和 RC 标为预发布。工作流仅用内置 `GITHUB_TOKEN` 授权草稿与发布任务，不需要个人令牌或签名证书。[应用内更新仍关闭](./adr/0001-remove-in-app-auto-update.md)。

## 失败重试

- 如果架构不匹配、安装启动测试跳过或失败，或附件缺失，工作流不会公开版本。先查看失败步骤和 `release-verification-<target>` 中的报告。
- 临时故障可重跑失败任务，或手动指定同一标签并勾选发布。重试会保留已匹配的附件，只替换同一草稿中需要重传的预期文件。
- 工作流保留已公开版本、手工创建或编辑过的草稿。自动草稿中包含一条提交标记，发布时自动移除，请勿在任务运行中改动草稿。标签移动、额外附件或尝试用更旧的正式版替换最新版都会使任务停止。若要修改已打标签的代码，请准备新版本，避免移动原标签。

## 校验下载文件

在 [GitHub Releases](https://github.com/voici5986/RecoPaste/releases) 下载同一版本的安装包和对应清单。x64 对应 `x86_64-pc-windows-msvc`，ARM64 对应 `aarch64-pc-windows-msvc`。以 x64 首个 Beta 版为例，在下载目录运行以下命令，核对文件名和完整摘要。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\RecoPaste_0.1.0-beta.1_x64-setup.exe
Get-Content -LiteralPath .\SHA256SUMS-x86_64-pc-windows-msvc.txt
```

摘要字母大小写不影响比对。安装包暂未签名，摘要可以检查下载内容是否一致，无法独立证明发布者身份。SPDX 清单来自源码和锁文件，不代表对安装包内容进行了完整扫描。
