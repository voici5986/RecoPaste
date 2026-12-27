# RecoPaste release guide

[简体中文](./release-verification.zh-CN.md) · [Release CI](../.github/workflows/release.yml)

## Daily development

The maintainer works directly on `master` by default. Run the [local checks](../CONTRIBUTING.md#quality-checks), review the changes and commit. Use `git push --no-follow-tags origin master` to push the branch without sending local version tags. A branch push alone triggers neither PR Check nor Release CI.

Release CI runs its own checks without requiring a pull request. Before the first release, rehearse the build on the remote `master` branch.

## Rehearse a build

In **Actions → Release CI → Run workflow**, select `master`, leave `tag_name` empty, and keep `publish` unchecked. If the form requires a tag or lacks the `publish` option, stop and check that the new workflow is on the remote `master` branch. A rehearsal pins a commit from `master` and skips the draft and publish jobs. It creates no tag or release.

Before publishing, confirm that both native Windows builds (x64 and ARM64), silent installations, startup checks and **Verify all eight rehearsal files** passed. Download both `release-verification-<target>` bundles from **Artifacts**. Each contains an installer, a SHA-256 manifest, an SPDX inventory and `install-smoke-<target>.md`. Check both reports for `status: passed`, an `observed runtime (ms)` of at least `8000`, and the matching architecture and installer digest.

**Do not run `scripts/release-smoke.mjs` on a development machine or self-hosted runner.** It only permits installation on disposable GitHub-hosted Windows runners. A temporary install directory cannot isolate shortcuts, uninstall registry entries, the regular RecoPaste profile or WebView2 cache. An existing instance can also prevent startup. For local checks, `pnpm check:release` uses temporary fixtures without installing or launching RecoPaste.

To test an existing tag, enter its name and keep `publish` unchecked. **Pushing a `v*` tag starts the publication workflow.** Use the manual workflow for a rehearsal.

## Prepare a version

1. On `master`, edit `## Unreleased` in [CHANGELOG.md](../CHANGELOG.md) and `## 未发布` in [CHANGELOG.zh-CN.md](../CHANGELOG.zh-CN.md). The first release uses a curated RecoPaste draft. For later releases, `pnpm release:notes` suggests entries from `feat`, `fix`, `perf`, and `revert` commits. Review the changes and translate them.

   The script checks changelog versions from newest to oldest for a local tag reachable from `HEAD`. The tagged commit must match RecoPaste's package name, version and latest dated heading in both changelogs for that release. A tag inherited from another project is skipped for suggestions but still blocks creating a tag with the same name. Leave the tag in place and check its origin.

   If the latest tag is missing or does not match, the script names the earlier tag it used. Suggestions may include changes already covered in the changelog. With no matching tag, it shows the bilingual draft or, if empty, the latest prepared notes without scanning older history. It never fetches or creates tags.
2. Use the existing headings for Features, Bug Fixes, Performance, Reverts, and Upgrade Notice as needed. Start each entry with `- `. Checks compare the order of headings, bullet counts, and link destinations. Review the translations for meaning.
3. Preview the release. These commands do not edit files, commit, tag, or push.

```powershell
pnpm check:release
pnpm release-beta
pnpm release-rc
pnpm release 0.1.0
```

The first Beta defaults to `0.1.0-beta.1`. Numbers increase within a prerelease channel. Switching to RC starts at `rc.1`. After a stable release the default advances to the next patch. Supply a base with `pnpm release-beta 0.2.0` or an exact version with `pnpm release 0.2.0-rc.2`.

4. Choose one preparation mode. `pnpm release-beta --write` edits files for manual review and commit. `pnpm release-beta --commit` prepares the files and makes a local commit. The latter requires an empty index and permits only unstaged changes to the two changelogs. Neither mode creates a tag. The same flags work for stable and RC releases.

   The script updates the app version in `package.json`, `src-tauri/Cargo.toml` and `src-tauri/Cargo.lock` and moves the two drafts under matching dated headings. Tauri reads `package.json`. With `--write`, review the diff, stage only the changed files from this set of five and commit on `master`.

5. Review the version commit and push `master` alone with `git push --no-follow-tags origin master`. To test this version without publishing, run the [build rehearsal](#rehearse-a-build) and stop here.

6. Confirm that `HEAD` is the intended version commit, that it is on the remote `master` branch and that the working tree is clean. Verify the version and create a local annotated tag. This example uses the first Beta.

```powershell
pnpm release --check v0.1.0-beta.1
pnpm release --tag
git show --no-patch v0.1.0-beta.1
```

## Publish

When ready to publish, push only the reviewed tag, for example `git push --no-follow-tags origin refs/tags/v0.1.0-beta.1`. No local release script pushes. To publish an existing tag manually, supply `tag_name` and check `publish`. Tags must point to a commit in the history of the remote `master` branch and use `vX.Y.Z`, `vX.Y.Z-beta.N`, or `vX.Y.Z-rc.N`.

1. CI pins the commit, checks the exact tag against the app version and both changelogs, and runs locked dependency installation, Biome, TypeScript, frontend tests, contract checks, rustfmt, Clippy, and Rust tests.
2. After verification, CI creates or resumes a draft for the same tag and commit. Each read-only Windows build job produces an NSIS installer, a SHA-256 manifest and an installation report. Both include the same SPDX inventory generated from the pinned source before dependency installation. The smoke test checks the installed `RecoPaste.exe` architecture and requires it to stay alive for eight seconds. Clipboard interaction and data migration need separate testing.
3. Once both native builds pass, CI validates all eight files and uploads them to the draft. It checks the assets in GitHub's release list, verifies the tag again and then reads the draft by ID. Both asset checks require the exact filenames, completed uploads, sizes and SHA-256 digests. Stable releases become Latest. Beta and RC builds are prereleases. Only the draft and publication jobs have write access through the built-in `GITHUB_TOKEN`. No personal token or signing certificate is needed. [In-app updates remain disabled](./adr/0001-remove-in-app-auto-update.md).

## Recover from failure

- A runner mismatch, skipped or failed smoke test, or missing asset blocks publication. Inspect the failing step and the report in `release-verification-<target>`.
- For transient failures, rerun failed jobs or dispatch the same tag with `publish` checked. A retry keeps matching files and replaces only expected files that need re-uploading on the same draft.
- CI leaves published releases and manually created or edited drafts alone. A draft contains a commit marker that CI removes on publication. Avoid editing it while a run is pending. Unexpected assets, moved tags and attempts to supersede a newer stable version also stop the workflow. If tagged code needs a fix, prepare a new version and leave the old tag in place.

## Verify a download

Get the installer and matching manifest from the same [GitHub release](https://github.com/voici5986/RecoPaste/releases). Use `x86_64-pc-windows-msvc` for x64 and `aarch64-pc-windows-msvc` for ARM64. For the first x64 Beta, run the following in the download folder and compare the filename and full digest.

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\RecoPaste_0.1.0-beta.1_x64-setup.exe
Get-Content -LiteralPath .\SHA256SUMS-x86_64-pc-windows-msvc.txt
```

Hexadecimal letter case does not matter. Installers are unsigned. Matching checksums establish consistency with the manifest and cannot independently authenticate the publisher. The SPDX inventory covers source and lockfiles, with no claim of a complete scan of the installer.
