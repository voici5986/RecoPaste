import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, toNamespacedPath } from "node:path";
import { test } from "node:test";
import { nextVersion, suggestNotes } from "./release.mjs";
import {
  checkMachine,
  readAssets,
  sha256,
  targets,
} from "./release-assets.mjs";
import { prepareDraft, publishDraft } from "./release-github.mjs";
import {
  compareVersions,
  parseVersion,
  prepareRelease,
  readRelease,
  releaseMetadata,
} from "./release-notes.mjs";
import { checkApplication, writeReport } from "./release-smoke.mjs";

const beta = "0.1.0-beta.1";
const sha = "a".repeat(40);

/**
 * Each test owns a temporary folder. The isolated Git fixture has no remotes.
 */
function tempDirectory(t) {
  const root = mkdtempSync(join(tmpdir(), "recopaste-release-"));
  t.after(() => {
    rmSync(root, { force: true, recursive: true });
  });
  return root;
}

function writeFiles(root, files) {
  for (const [file, text] of Object.entries(files))
    writeFileSync(join(root, file), text);
}

/**
 * Create the minimal bilingual project with the app and an unrelated Cargo package.
 */
function project(t) {
  const root = tempDirectory(t);
  mkdirSync(join(root, "src-tauri"));
  writeFiles(root, {
    "CHANGELOG.md":
      "# Changelog\n\n## Unreleased\n\n### ✨ Features\n\n- First [entry](https://example.org/1)\n",
    "CHANGELOG.zh-CN.md":
      "# 更新日志\n\n## 未发布\n\n### ✨ 新功能\n\n- 第一[条](https://example.org/1)\n",
    "package.json": '{\n  "name": "reco-paste",\n  "version": "0.1.0"\n}\n',
    "src-tauri/Cargo.lock":
      'version = 4\r\n\r\n[[package]]\r\nname = "Other"\r\nversion = "1.0.0"\r\n\r\n[[package]]\r\nname = "RecoPaste"\r\nversion = "0.1.0"\r\n',
    "src-tauri/Cargo.toml":
      '[package]\nname = "RecoPaste"\nversion = "0.1.0"\n[dependencies]\nother = "1"\n',
    "src-tauri/tauri.conf.json":
      '{"version":"../package.json","bundle":{"createUpdaterArtifacts":false}}',
  });
  return root;
}

function prepare(root, version) {
  writeFiles(root, prepareRelease(readRelease(root), version, "2026-12-12"));
  return readRelease(root);
}

test("repository versions, pending notes and release history agree", () => {
  const state = readRelease();
  if (state.last) releaseMetadata(state, `v${state.version}`);
});

test("the first release never infers notes from inherited Git history", (t) => {
  const state = readRelease(project(t));
  const notes = suggestNotes(state, () => {
    assert.fail("Unexpected Git history query");
  });
  assert.match(notes, /First/);
  assert.match(notes, /第一/);
  assert.throws(() => releaseMetadata(state, "v0.1.0"), /dated notes/);
  assert.equal(nextVersion(state, null, "beta"), beta);
  assert.equal(nextVersion(state), "0.1.0");
});

test("preview is read-only and actual release commands require GitHub Actions", (t) => {
  const root = project(t);
  const before = readRelease(root);
  const output = execFileSync(
    process.execPath,
    [resolve("scripts/release.mjs"), "--beta"],
    { cwd: root, encoding: "utf8" },
  );
  assert.match(output, /Preview only: v0\.1\.0-beta\.1/);
  assert.deepEqual(readRelease(root), before);
  const attempt = spawnSync(
    process.execPath,
    [resolve("scripts/release-github.mjs"), "publish"],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GH_TOKEN: "", GITHUB_ACTIONS: "false" },
    },
  );
  assert.equal(attempt.status, 1);
  assert.match(attempt.stderr, /restricted/);
});

/**
 * Git can expand a Windows short or namespaced temp path to its long form.
 */
function assertGitRoot(root, topLevel) {
  assert.equal(
    relative(realpathSync.native(root), realpathSync.native(topLevel)),
    "",
  );
}

test("Git fixture guard accepts Windows path aliases but rejects other roots", (t) => {
  const root = project(t);
  assertGitRoot(toNamespacedPath(root), root);
  assert.throws(() => {
    assertGitRoot(root, join(root, "src-tauri"));
  }, assert.AssertionError);
});

/**
 * Run the release CLI against real Git refs without inheriting the caller's index.
 */
function gitProject(t) {
  const root = project(t);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => {
      return !key.startsWith("GIT_");
    }),
  );
  env.GIT_CONFIG_GLOBAL = join(root, ".git", "empty-global");
  env.GIT_CONFIG_NOSYSTEM = "1";
  const options = { cwd: root, encoding: "utf8", env, stdio: "pipe" };
  function git(...args) {
    return execFileSync("git", args, options).trim();
  }
  function release(...args) {
    return execFileSync(
      process.execPath,
      [resolve("scripts/release.mjs"), ...args],
      options,
    );
  }

  git("init", "--quiet", "--initial-branch=master");
  assertGitRoot(root, git("rev-parse", "--show-toplevel"));
  assert.equal(git("remote"), "");
  git("config", "user.name", "Release test");
  git("config", "user.email", "release-test@example.invalid");
  git("add", "--", ...Object.keys(readRelease(root).files));
  git("commit", "-m", "chore: seed fixture");
  return { git, release, root };
}

test("version commit and annotated tag are separate and refuse unrelated changes", (t) => {
  const { git, release, root } = gitProject(t);
  const original = git("rev-parse", "HEAD");
  writeFiles(root, { "extra.txt": "unrelated" });
  assert.throws(
    () => release("--beta", "--commit"),
    /Unexpected staged or working tree change/,
  );
  assert.equal(git("rev-parse", "HEAD"), original);
  assert.equal(readRelease(root).version, "0.1.0");
  rmSync(join(root, "extra.txt"));

  release("--beta", "--commit");
  assert.equal(git("log", "-1", "--format=%s"), `chore: release v${beta}`);
  assert.equal(git("tag", "--list"), "");
  assert.equal(git("status", "--porcelain"), "");
  release("--check", `v${beta}`);
  release("--tag");
  assert.equal(git("cat-file", "-t", `v${beta}`), "tag");
  assert.equal(git("rev-parse", `v${beta}^{commit}`), git("rev-parse", "HEAD"));
  assert.throws(() => release("--tag"), /already exists/);
  assert.match(release("--notes"), /No user-facing commits/);

  const { files } = readRelease(root);
  writeFiles(root, {
    "CHANGELOG.md": files["CHANGELOG.md"].replace(
      "## Unreleased",
      "## Unreleased\n\n### ✨ Features\n\n- New item",
    ),
    "CHANGELOG.zh-CN.md": files["CHANGELOG.zh-CN.md"].replace(
      "## 未发布",
      "## 未发布\n\n### ✨ 新功能\n\n- 新条目",
    ),
  });
  git("add", "--", "CHANGELOG.md");
  release("--check");
  assert.throws(() => release("--check", "--staged"), /changelogs differ/);
  git("add", "--", "CHANGELOG.zh-CN.md");
  release("--check", "--staged");
});

test("only supported, exact versions are accepted and sorted numerically", () => {
  for (const value of [
    "v1.2.3",
    "1.2.3-rc",
    "01.0.0",
    "1.2.3-beta.0",
    "1.2.3-beta.01",
    "1.0.0-alpha.1",
    "0.1.0+test",
    "1.0.0\n",
    "1.65536.0",
  ]) {
    assert.throws(() => parseVersion(value), /Invalid release version/);
  }
  const ordered = [
    beta,
    "0.1.0-beta.10",
    "0.1.0-rc.1",
    "0.1.0",
    "0.2.0",
    "0.10.0",
  ];
  assert.deepEqual([...ordered].reverse().sort(compareVersions), ordered);
});

test("round trip keeps Cargo dependencies, resets pending notes and rejects prefix tags", (t) => {
  const root = project(t);
  const state = prepare(root, beta);
  assert.match(
    state.files["src-tauri/Cargo.lock"],
    /name = "Other"\r\nversion = "1\.0\.0"/,
  );
  assert.equal(state.en.draft, "");
  assert.equal(state.zh.draft, "");
  for (const tag of ["v0.1.0", "v0.1.0-beta.10", beta]) {
    assert.throws(() => releaseMetadata(state, tag), /matching tag/);
  }
  assert.equal(releaseMetadata(state, `v${beta}`).prerelease, true);
  assert.throws(() => prepareRelease(state, "0.1.0"), /Unreleased/);
  assert.equal(nextVersion(state, null, "beta"), "0.1.0-beta.2");
  assert.equal(nextVersion(state, null, "rc"), "0.1.0-rc.1");
  assert.equal(nextVersion(state), "0.1.0");
  writeFiles(root, {
    "CHANGELOG.md": state.files["CHANGELOG.md"].replace(
      "## Unreleased",
      "## Unreleased\n\n### 🐛 Bug Fixes\n\n- Stable patch",
    ),
    "CHANGELOG.zh-CN.md": state.files["CHANGELOG.zh-CN.md"].replace(
      "## 未发布",
      "## 未发布\n\n### 🐛 问题修复\n\n- 正式修复",
    ),
  });
  assert.throws(() => prepareRelease(readRelease(root), beta), /newer/);
  const stable = prepare(root, "0.1.0");
  const notes = releaseMetadata(stable, "v0.1.0");
  assert.equal(notes.prerelease, false);
  assert.match(notes.body, /Stable patch/);
  assert.match(notes.body, /正式修复/);
  assert.doesNotMatch(notes.body, /First|第一/);
  assert.equal(nextVersion(stable, null, "beta"), "0.1.1-beta.1");
});

test("rejects mismatched app versions, installer configuration and translations", (t) => {
  const root = project(t);
  const { files } = readRelease(root);
  for (const file of ["src-tauri/Cargo.toml", "src-tauri/Cargo.lock"]) {
    writeFiles(root, {
      ...files,
      [file]: files[file].replace("0.1.0", "0.1.1"),
    });
    assert.throws(() => readRelease(root), /Version mismatch/);
  }
  const config = "src-tauri/tauri.conf.json";
  writeFiles(root, {
    ...files,
    [config]: files[config].replace("false", "true"),
  });
  assert.throws(() => readRelease(root), /updater/);
  const log = "CHANGELOG.zh-CN.md";
  for (const text of [
    files[log].replace("org/1", "org/2"),
    `${files[log]}- 多余条目\n`,
    "# 更新日志\n\n## 未发布\n",
  ]) {
    writeFiles(root, { ...files, [log]: text });
    assert.throws(() => readRelease(root), /changelogs differ/);
  }
  writeFiles(root, files);
  const ready = prepare(root, beta);
  const original = ready.files[log];
  writeFiles(root, { [log]: original.replace("2026-12-12", "2026-12-13") });
  assert.throws(() => readRelease(root), /changelogs differ/);
  writeFiles(root, { [log]: `${original}\n## [${original.split("## [")[1]}` });
  assert.throws(() => readRelease(root), /Duplicate/);
});

test("release notes use the preceding reachable tag after --write and a manual commit", (t) => {
  const { git, release, root } = gitProject(t);
  git("commit", "--allow-empty", "-m", "feat: before first release");
  release("--beta", "--commit");
  release("--tag");
  git("commit", "--allow-empty", "-m", "feat(clip): new feature");
  const feature = git("rev-parse", "HEAD");
  git("tag", "v9.9.9");
  git("commit", "--allow-empty", "-m", "docs: internal");
  git("commit", "--allow-empty", "-m", "fix!: startup");
  const { files } = readRelease(root);
  writeFiles(root, {
    "CHANGELOG.md": files["CHANGELOG.md"].replace(
      "## Unreleased",
      "## Unreleased\n\n### ✨ Features\n\n- Next item",
    ),
    "CHANGELOG.zh-CN.md": files["CHANGELOG.zh-CN.md"].replace(
      "## 未发布",
      "## 未发布\n\n### ✨ 新功能\n\n- 下一项",
    ),
  });
  release("--beta", "--write");
  const prepared = release("--notes");
  git(
    "commit",
    "--only",
    "-m",
    "chore: prepare beta.2",
    "--",
    ...Object.keys(files),
  );
  assert.equal(readRelease(root).last, "0.1.0-beta.2");
  assert.equal(git("tag", "--list", "v0.1.0-beta.2"), "");
  const notes = release("--notes");
  assert.equal(notes, prepared);
  assert.match(notes, /✨ Features[\s\S]+new feature/);
  assert.ok(notes.includes(`/commit/${feature}`));
  assert.match(notes, /🐛 Bug Fixes[\s\S]+startup/);
  assert.doesNotMatch(notes, /internal|before first release/);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("tag", "--list", "v0.1.0-beta.2"), "");

  git("switch", "-c", "side");
  git("commit", "--allow-empty", "-m", "fix: side branch only");
  git("tag", "v0.1.0-beta.2");
  assert.match(
    release("--notes"),
    /No user-facing commits since v0\.1\.0-beta\.2/,
  );
  git("switch", "master");
  assert.equal(release("--notes"), notes);
});

test("release notes ignore tag display settings and same-named branches", (t) => {
  const { git, release } = gitProject(t);
  release("--beta", "--commit");
  release("--tag");
  git("commit", "--allow-empty", "-m", "perf: faster search");
  git("branch", `v${beta}`);
  git("tag", "v9.9.9");
  git("config", "column.tag", "always");

  const notes = release("--notes");
  assert.match(notes, /Performance[\s\S]+faster search/);
  assert.doesNotMatch(notes, /First|第一/);
});

test("an inherited tag with the exact version cannot introduce another project's history", (t) => {
  const { git, release, root } = gitProject(t);
  const prepared = prepare(root, beta);
  const manifest = prepared.files["package.json"];
  writeFiles(root, {
    "package.json": manifest.replace("reco-paste", "eco-paste"),
  });
  git("commit", "-am", "chore: inherited release");
  const inherited = git("rev-parse", "HEAD");
  writeFiles(root, { "package.json": manifest });
  git("commit", "-am", "feat: inherited history");
  const curated = release("--notes");
  git("tag", "-a", `v${beta}`, inherited, "-m", "Inherited tag");

  assert.equal(release("--notes"), curated);
  assert.match(curated, /第一[\s\S]+First/);
  assert.throws(() => release("--tag"), /already exists/);
  assert.equal(git("rev-parse", `v${beta}^{commit}`), inherited);
  assert.equal(git("status", "--porcelain"), "");
});

test("a tag without matching bilingual release headings falls back to the last valid tag", (t) => {
  const { git, release, root } = gitProject(t);
  const first = prepare(root, beta);
  git("commit", "-am", "chore: first release");
  git("tag", `v${beta}`);
  git("commit", "--allow-empty", "-m", "fix: search after beta.1");
  const notes = release("--notes");
  assert.match(notes, /search after beta\.1/);

  writeFiles(root, {
    "CHANGELOG.md": first.files["CHANGELOG.md"].replace(
      "## Unreleased",
      "## Unreleased\n\n### 🐛 Bug Fixes\n\n- Search",
    ),
    "CHANGELOG.zh-CN.md": first.files["CHANGELOG.zh-CN.md"].replace(
      "## 未发布",
      "## 未发布\n\n### 🐛 问题修复\n\n- 搜索",
    ),
  });
  const second = prepare(root, "0.1.0-beta.2");
  const log = "CHANGELOG.zh-CN.md";
  writeFiles(root, { [log]: first.files[log] });
  git("commit", "-am", "chore: partial version change");
  git("tag", `v${second.version}`);
  writeFiles(root, { [log]: second.files[log] });
  git("commit", "-am", "chore: finish version change");
  assert.equal(release("--notes"), notes);
});

test("release notes show the curated first entry before the first tag exists", (t) => {
  const { git, release, root } = gitProject(t);
  git("tag", "v1.0.0");
  git("commit", "--allow-empty", "-m", "feat: inherited history");
  release("--beta", "--commit");
  const notes = release("--notes");
  assert.match(notes, /First/);
  assert.match(notes, /第一/);
  assert.doesNotMatch(notes, /inherited history/);

  const { files } = readRelease(root);
  writeFiles(root, {
    "CHANGELOG.md": files["CHANGELOG.md"].replace(
      "## Unreleased",
      "## Unreleased\n\n### 🐛 Bug Fixes\n\n- Pending change",
    ),
    "CHANGELOG.zh-CN.md": files["CHANGELOG.zh-CN.md"].replace(
      "## 未发布",
      "## 未发布\n\n### 🐛 问题修复\n\n- 待发布改动",
    ),
  });
  const pending = release("--notes");
  assert.match(pending, /Pending change/);
  assert.match(pending, /待发布改动/);
  assert.doesNotMatch(pending, /inherited history|First|第一/);
});

/**
 * The bundle directory is always an empty temporary folder. Never discover
 * or execute an installer from the developer's working tree.
 */
function smokeProbe(root, target, env) {
  return spawnSync(
    process.execPath,
    [
      "scripts/release-smoke.mjs",
      "--target",
      target,
      "--bundle-dir",
      root,
      "--report",
      join(root, "smoke.md"),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...env, GITHUB_OUTPUT: join(root, "output") },
    },
  );
}

test("installer smoke refuses local, self-hosted and non-Windows environments before accessing a bundle", (t) => {
  const root = tempDirectory(t);
  const target =
    process.arch === "arm64"
      ? "aarch64-pc-windows-msvc"
      : "x86_64-pc-windows-msvc";
  for (const [actions, environment, os] of [
    ["", "", ""],
    ["true", "", "Windows"],
    ["true", "self-hosted", "Windows"],
    ["", "github-hosted", "Windows"],
    ["true", "github-hosted", ""],
  ]) {
    const child = smokeProbe(root, target, {
      GITHUB_ACTIONS: actions,
      RUNNER_ENVIRONMENT: environment,
      RUNNER_OS: os,
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /GitHub-hosted Windows runner/);
    assert.equal(existsSync(join(root, "smoke.md")), false);
    assert.equal(existsSync(join(root, "output")), false);
  }
});

test("a non-native runner reports skipped and fails without installing", (t) => {
  const root = tempDirectory(t);
  const target =
    process.arch === "x64"
      ? "aarch64-pc-windows-msvc"
      : "x86_64-pc-windows-msvc";
  const report = join(root, "smoke.md");
  const child = smokeProbe(root, target, {
    GITHUB_ACTIONS: "true",
    RUNNER_ENVIRONMENT: "github-hosted",
    RUNNER_OS: "Windows",
  });
  assert.equal(child.status, 1);
  assert.match(
    readFileSync(report, "utf8"),
    /status: cross-(platform|arch)-skipped/,
  );
  assert.match(readFileSync(join(root, "output"), "utf8"), /-skipped/);
});

test("even a clean early exit fails the startup check", async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  const report = {};
  await assert.rejects(
    checkApplication(child, report),
    /exited during smoke window: code=0/,
  );
  assert.ok(Number.isInteger(report.observedMs));
});

test("installed PE must match the expected architecture", (t) => {
  const path = join(tempDirectory(t), "sample.bin");
  const pe = Buffer.alloc(128);
  pe.write("MZ");
  pe.writeUInt32LE(64, 0x3c);
  pe.write("PE", 64);
  pe.writeUInt16LE(0x8664, 68);
  writeFileSync(path, pe);
  checkMachine(path, "x64");
  assert.throws(() => checkMachine(path, "arm64"), /native arm64/);
  pe.writeUInt16LE(0xaa64, 68);
  writeFileSync(path, pe);
  checkMachine(path, "arm64");
});

test("staging selects only the exact native NSIS installer and never overwrites a file", (t) => {
  const root = project(t);
  prepare(root, beta);
  const output = join(root, "release-assets");
  mkdirSync(output);
  function stage(target) {
    return execFileSync(
      process.execPath,
      [resolve("scripts/release-assets.mjs"), "--stage", target],
      { cwd: root, encoding: "utf8", stdio: "pipe" },
    );
  }
  assert.throws(() => stage("invalid"), /Unsupported Windows release target/);
  for (const [target, arch] of targets) {
    const folder = join(
      root,
      "src-tauri",
      "target",
      target,
      "release",
      "bundle",
      "nsis",
    );
    mkdirSync(folder, { recursive: true });
    const name = `RecoPaste_${beta}_${arch}-setup.exe`;
    writeFiles(folder, { [`RecoPaste_0.1.0_${arch}-setup.exe`]: "stale" });
    assert.throws(() => stage(target), /Missing NSIS installer/);
    writeFiles(folder, { [name]: target });
    stage(target);
    writeFiles(folder, { [name]: "replacement" });
    assert.throws(() => stage(target), /EEXIST/);
    assert.equal(readFileSync(join(output, name), "utf8"), target);
  }
  assert.equal(readdirSync(output).length, 2);
});

/**
 * Exercise the real hash CLI with inert bytes, never an executable installer.
 */
function evidence(t, root = tempDirectory(t), version = beta) {
  for (const [target, arch] of targets) {
    const folder = join(root, `release-verification-${target}`);
    mkdirSync(folder);
    const installer = join(folder, `RecoPaste_${version}_${arch}-setup.exe`);
    writeFileSync(installer, `fixture for ${target}`);
    execFileSync(process.execPath, [
      "scripts/release-hashes.mjs",
      "--target",
      target,
      "--bundle-dir",
      folder,
      "--output",
      join(folder, `SHA256SUMS-${target}.txt`),
    ]);
    writeFiles(folder, {
      [`RecoPaste-${target}-sbom.spdx.json`]:
        '{"spdxVersion":"SPDX-2.3","packages":[{"name":"RecoPaste"}]}',
    });
    writeReport(join(folder, `install-smoke-${target}.md`), {
      details: "fixture",
      digest: sha256(installer),
      expectedArchitecture: arch,
      hostArchitecture: arch,
      hostPlatform: "win32",
      observedMs: 8000,
      status: "passed",
      target,
    });
  }
  return root;
}

test("release rehearsal verifies the eight downloaded files without a release tag or token", (t) => {
  const root = project(t);
  const { version, last } = readRelease(root);
  assert.equal(last, void 0);
  const artifacts = join(root, "release-artifacts");
  mkdirSync(artifacts);
  evidence(t, artifacts, version);
  function verify() {
    return execFileSync(
      process.execPath,
      [resolve("scripts/release-assets.mjs"), "--all"],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, GH_TOKEN: "" },
        stdio: "pipe",
      },
    );
  }
  assert.match(
    verify(),
    /Validated 8 files for Windows x64 and ARM64 at v0\.1\.0\./,
  );
  const target = "aarch64-pc-windows-msvc";
  rmSync(
    join(
      artifacts,
      `release-verification-${target}`,
      `install-smoke-${target}.md`,
    ),
  );
  assert.throws(verify, /asset count/);
});

test("both native installers, checksums, SPDX inventories and smoke reports are mandatory", (t) => {
  const root = evidence(t);
  const assets = readAssets(root, beta);
  assert.equal(assets.length, 8);
  const extra = join(root, "unexpected");
  writeFileSync(extra, "unexpected asset");
  assert.throws(() => readAssets(root, beta), /verification directories/);
  rmSync(extra);
  const target = "aarch64-pc-windows-msvc";
  const folder = join(root, `release-verification-${target}`);
  const smoke = `install-smoke-${target}.md`;
  const original = readFileSync(join(folder, smoke), "utf8");
  for (const [from, to] of [
    ["passed", "cross-arch-skipped"],
    ["arm64", "x64"],
    ["passed", "passed\n- status: failed"],
    ["- observed runtime (ms): 8000", ""],
    ["8000", "7999"],
    ["8000", "8000ms"],
    ["8000", "8000\n- observed runtime (ms): 1"],
    ["SHA256: ", "SHA256: 0"],
  ]) {
    writeFiles(folder, { [smoke]: original.replace(from, to) });
    assert.throws(() => readAssets(root, beta), /smoke report/);
  }
  writeFiles(folder, {
    [smoke]: original,
    [`RecoPaste-${target}-sbom.spdx.json`]:
      '{"spdxVersion":"SPDX-2.3","packages":[{"name":"Other"}]}',
  });
  assert.throws(() => readAssets(root, beta), /SBOM differs/);
  writeFiles(folder, {
    [smoke]: original,
    [`RecoPaste-${target}-sbom.spdx.json`]: "{}",
  });
  assert.throws(() => readAssets(root, beta), /SPDX/);
  writeFiles(folder, { [`RecoPaste_${beta}_arm64-setup.exe`]: "changed" });
  assert.throws(() => readAssets(root, beta), /Wrong SHA256/);
  rmSync(join(folder, smoke));
  assert.throws(() => readAssets(root, beta), /asset count/);
});

/**
 * In-memory releases API. All mutation requests are recorded for fail-closed tests.
 */
function mockGitHub() {
  const state = { changes: [], releases: [], sha };

  /**
   * Return independent snapshots so later draft edits cannot change a prior response.
   */
  async function api(path, options = {}) {
    const { method = "GET", json, asset } = options;
    if (method !== "GET") state.changes.push({ json, method, path });
    if (path.startsWith("git/ref/tags/"))
      return { object: { sha: "annotation", type: "tag" } };
    if (path === "git/tags/annotation")
      return { object: { sha: state.sha, type: "commit" } };
    if (path.startsWith("releases?")) {
      const page = Number(path.split("page=").at(-1));
      return structuredClone(
        state.releases.slice((page - 1) * 100, page * 100),
      );
    }
    if (method === "POST" && path === "releases") {
      const draft = { ...json, assets: [], id: 42 };
      state.releases.unshift(draft);
      return structuredClone(draft);
    }
    const draft = state.releases[0];
    if (path === "releases/42") {
      if (method === "PATCH") Object.assign(draft, json);
      return structuredClone(draft);
    }
    if (method === "DELETE" && path.startsWith("releases/assets/")) {
      draft.assets = draft.assets.filter((item) => {
        return path !== `releases/assets/${item.id}`;
      });
      return null;
    }
    if (method === "POST" && path === `releases/42/assets?name=${asset.name}`) {
      if (state.failUpload) throw new Error("Upload interrupted");
      const remote = {
        ...asset,
        id: draft.assets.length + 1,
        state: "uploaded",
      };
      if (state.corrupt) remote.digest = null;
      draft.assets.push(remote);
      return structuredClone(remote);
    }
    assert.fail(`Unexpected API call: ${method} ${path}`);
  }
  return { api, state };
}

const sampleAssets = [
  { digest: "sha256:example", name: "sample.exe", size: 50 },
];

for (const version of [beta, "0.1.0-rc.1", "0.1.0"]) {
  test(`${version} is published once with the right prerelease and Latest flags`, async (t) => {
    const { api, state } = mockGitHub();
    const metadata = releaseMetadata(
      prepare(project(t), version),
      `v${version}`,
    );
    const id = await prepareDraft(api, metadata, sha);
    assert.equal(id, 42);
    assert.equal(state.releases[0].draft, true);
    assert.ok(state.releases[0].body.includes(sha));
    state.releases[0].target_commitish = "master";
    assert.equal(await prepareDraft(api, metadata, sha), id);
    assert.equal(state.changes.length, 1);
    const assets =
      version === beta ? readAssets(evidence(t), version) : sampleAssets;
    await publishDraft(api, metadata, sha, id, assets);
    assert.equal(state.releases[0].assets.length, assets.length);
    const result = state.changes.at(-1);
    assert.equal(result.method, "PATCH");
    assert.equal(result.json.body, metadata.body);
    assert.equal(result.json.draft, false);
    assert.equal(result.json.prerelease, version !== "0.1.0");
    assert.equal(
      result.json.make_latest,
      version === "0.1.0" ? "true" : "false",
    );
    state.changes.length = 0;
    await assert.rejects(prepareDraft(api, metadata, sha), /published/);
    await assert.rejects(
      publishDraft(api, metadata, sha, id, assets),
      /published/,
    );
    assert.deepEqual(state.changes, []);
  });
}

test("failed upload or remote digest mismatch preserves the draft for a safe retry", async (t) => {
  const { api, state } = mockGitHub();
  const metadata = releaseMetadata(prepare(project(t), beta), `v${beta}`);
  const id = await prepareDraft(api, metadata, sha);
  state.failUpload = true;
  await assert.rejects(
    publishDraft(api, metadata, sha, id, sampleAssets),
    /interrupted/,
  );
  assert.ok(state.releases[0].draft);
  state.failUpload = false;
  state.corrupt = true;
  await assert.rejects(
    publishDraft(api, metadata, sha, id, sampleAssets),
    /verification/,
  );
  assert.ok(state.releases[0].draft);
  state.corrupt = false;
  await publishDraft(api, metadata, sha, id, sampleAssets);
  assert.equal(state.releases[0].assets.length, 1);
  assert.equal(state.releases[0].draft, false);
});

test("unknown assets and moved tags block publication before any write", async (t) => {
  const { api, state } = mockGitHub();
  const metadata = releaseMetadata(prepare(project(t), beta), `v${beta}`);
  const id = await prepareDraft(api, metadata, sha);
  state.changes.length = 0;
  state.releases[0].assets.push({ name: "unexpected.exe" });
  await assert.rejects(
    publishDraft(api, metadata, sha, id, sampleAssets),
    /Unexpected draft asset/,
  );
  state.sha = "b".repeat(40);
  await assert.rejects(
    publishDraft(api, metadata, sha, id, sampleAssets),
    /no longer points/,
  );
  assert.deepEqual(state.changes, []);
});

test("the final release listing cannot introduce extra, missing or modified assets", async (t) => {
  const metadata = releaseMetadata(prepare(project(t), beta), `v${beta}`);
  const assets = readAssets(evidence(t), beta);
  for (const change of [
    "extra",
    "duplicate",
    "missing",
    "state",
    "size",
    "digest",
  ]) {
    const { api, state } = mockGitHub();
    const id = await prepareDraft(api, metadata, sha);

    /**
     * Only the list response shows the edit. The release-by-ID endpoint is stale.
     */
    async function editListing(path, options) {
      const response = await api(path, options);
      if (!path.startsWith("releases?")) return response;
      const remote = response[0].assets;
      assert.equal(remote.length, 8);
      if (change === "extra") remote.push({ name: "unknown.exe" });
      else if (change === "duplicate") remote.push(remote[0]);
      else if (change === "missing") remote.pop();
      else remote[0][change] = null;
      return response;
    }
    await assert.rejects(
      publishDraft(editListing, metadata, sha, id, assets),
      /Unexpected draft asset|asset verification failed/,
      change,
    );
    assert.equal(state.releases[0].draft, true);
    assert.equal(
      state.changes.some(({ method }) => {
        return method === "PATCH";
      }),
      false,
    );
  }
});

test("publication rechecks the draft after the final tag lookup", async (t) => {
  const { api, state } = mockGitHub();
  const metadata = releaseMetadata(prepare(project(t), beta), `v${beta}`);
  const id = await prepareDraft(api, metadata, sha);

  /**
   * Only the final tag lookup sees uploaded files. Change one after the
   * release listing passed so the last draft read must catch the edit.
   */
  async function editAfterTagLookup(path, options) {
    const response = await api(path, options);
    const draft = state.releases[0];
    if (path === "git/tags/annotation" && draft.assets.length) {
      draft.assets[0].digest = "sha256:changed";
    }
    return response;
  }
  await assert.rejects(
    publishDraft(editAfterTagLookup, metadata, sha, id, sampleAssets),
    /asset verification failed/,
  );
  assert.equal(state.releases[0].draft, true);
  assert.equal(state.changes.at(-1).method, "POST");
});

test("manual drafts, edited notes and drafts for a previous commit are left untouched", async (t) => {
  const { api, state } = mockGitHub();
  const metadata = releaseMetadata(prepare(project(t), beta), `v${beta}`);
  const id = await prepareDraft(api, metadata, sha);
  const original = state.releases[0].body;
  state.changes.length = 0;
  state.releases[0].prerelease = false;
  await assert.rejects(prepareDraft(api, metadata, sha), /unrelated/);
  state.releases[0].prerelease = true;
  for (const body of [
    metadata.body,
    `${original}\nManual addition`,
    original.replace(sha, "b".repeat(40)),
  ]) {
    state.releases[0].body = body;
    await assert.rejects(prepareDraft(api, metadata, sha), /unrelated/);
    await assert.rejects(
      publishDraft(api, metadata, sha, id, sampleAssets),
      /unrelated/,
    );
  }
  assert.deepEqual(state.changes, []);
});

test("a retry keeps verified assets and checks the tag again after uploading", async (t) => {
  const { api, state } = mockGitHub();
  const metadata = releaseMetadata(prepare(project(t), beta), `v${beta}`);
  const id = await prepareDraft(api, metadata, sha);
  state.releases[0].assets.push({
    ...sampleAssets[0],
    id: 1,
    state: "uploaded",
  });
  state.changes.length = 0;
  async function moveTagOnUpload(path, options) {
    const response = await api(path, options);
    if (options?.asset) state.sha = "c".repeat(40);
    return response;
  }
  const assets = [
    ...sampleAssets,
    { digest: "sha256:other", name: "other.exe", size: 60 },
  ];
  await assert.rejects(
    publishDraft(moveTagOnUpload, metadata, sha, id, assets),
    /no longer points/,
  );
  assert.equal(state.changes.length, 1);
  assert.equal(state.changes[0].path, "releases/42/assets?name=other.exe");
  assert.equal(state.releases[0].draft, true);
});

test("a newer stable version on a later page prevents replacing Latest", async (t) => {
  const { api, state } = mockGitHub();
  const metadata = releaseMetadata(prepare(project(t), "0.1.0"), "v0.1.0");
  state.releases = Array(100).fill({
    prerelease: true,
    tag_name: "v0.2.0-beta.1",
  });
  state.releases.push({ draft: false, prerelease: false, tag_name: "v0.2.0" });
  await assert.rejects(prepareDraft(api, metadata, sha), /newer stable/);
  assert.deepEqual(state.changes, []);
});
