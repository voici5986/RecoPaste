import { readFileSync } from "node:fs";
import { join } from "node:path";

export const repository = "https://github.com/voici5986/RecoPaste";
export const changelogs = ["CHANGELOG.md", "CHANGELOG.zh-CN.md"];
export const versionFiles = [
  "package.json",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
];

const sections = new Map([
  ["✨ Features", "✨ 新功能"],
  ["🐛 Bug Fixes", "🐛 问题修复"],
  ["⚡️ Performance", "⚡️ 性能优化"],
  ["⏪ Reverts", "⏪ 回退"],
  ["⚠️ Upgrade Notice", "⚠️ 升级说明"],
]);

/**
 * Accept the release channels used by the Windows installer and GitHub.
 */
export function parseVersion(version) {
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(beta|rc)\.([1-9]\d*))?$/.exec(
      version,
    );
  if (
    !match ||
    match[0] !== version ||
    [match[1], match[2], match[3], match[5] ?? 0].some((part) => {
      return Number(part) > 65535;
    })
  ) {
    throw new Error(
      `Invalid release version: ${version}. Use X.Y.Z, X.Y.Z-beta.N or X.Y.Z-rc.N.`,
    );
  }
  const [, major, minor, patch, channel, number] = match;
  return {
    base: `${major}.${minor}.${patch}`,
    channel,
    number: Number(number ?? 0),
    version,
  };
}

/**
 * Compare numeric components before channel and prerelease sequence.
 */
export function compareVersions(left, right) {
  function parts(version) {
    const { base, channel, number } = parseVersion(version);
    return [
      ...base.split(".").map(Number),
      channel === "beta" ? 0 : channel === "rc" ? 1 : 2,
      number,
    ];
  }

  const a = parts(left);
  const b = parts(right);
  for (const [index, value] of a.entries()) {
    if (value !== b[index]) return value - b[index];
  }
  return 0;
}

/**
 * Locate the application by package name even when Cargo reorders the lockfile.
 */
function cargoVersion(text, file) {
  const pattern = file.endsWith(".lock")
    ? /^\[\[package\]\]\r?$/gm
    : /^\[package\]\r?$/gm;
  const blocks = text
    .split(pattern)
    .slice(1)
    .map((block) => {
      return block.split(/^\[/m, 1)[0];
    })
    .filter((block) => {
      return /^name\s*=\s*"RecoPaste"\s*$/m.test(block);
    });
  const match = /^version\s*=\s*"([^"]+)"/m.exec(blocks[0] ?? "");
  if (blocks.length !== 1 || !match)
    throw new Error(`Expected one RecoPaste package in ${file}`);
  const start =
    text.indexOf(blocks[0]) + match.index + match[0].indexOf('"') + 1;

  return { start, version: match[1] };
}

/**
 * Only replace the three app versions. Dependency versions must stay untouched.
 */
export function versionChanges(files, version) {
  parseVersion(version);
  const changes = {};
  for (const file of versionFiles) {
    const text = files[file];
    if (file === "package.json") {
      changes[file] = text.replace(
        /^ {2}"version": "[^"]+"/m,
        `  "version": "${version}"`,
      );
      if (JSON.parse(changes[file]).version !== version)
        throw new Error("Cannot update package.json version");
      continue;
    }
    const current = cargoVersion(text, file);
    changes[file] =
      text.slice(0, current.start) +
      version +
      text.slice(current.start + current.version.length);
  }
  return changes;
}

/**
 * Keep the pending section separate. Only a complete, exact heading can be released.
 */
function parseLog(text, language) {
  const [intro, ...blocks] = text
    .replaceAll("\r\n", "\n")
    .trim()
    .split(/^## /m);
  const pending = language === "en" ? "Unreleased" : "未发布";
  const [header, ...draft] = (blocks.shift() ?? "").split("\n");
  if (header !== pending) throw new Error(`Missing ## ${pending} section`);

  const entries = [];
  for (const block of blocks) {
    const [heading, ...lines] = block.split("\n");
    const match = /^\[([^\]]+)\]\(([^)]+)\) \((\d{4}-\d{2}-\d{2})\)$/.exec(
      heading,
    );
    if (!match) throw new Error(`Invalid changelog heading: ${heading}`);
    const [, version, url, date] = match;
    parseVersion(version);
    if (
      url !== `${repository}/releases/tag/v${version}` ||
      new Date(date).toISOString().slice(0, 10) !== date
    ) {
      throw new Error(`Invalid release URL or date: ${heading}`);
    }
    if (
      entries.length &&
      compareVersions(entries.at(-1).version, version) <= 0
    ) {
      throw new Error(`Duplicate or out-of-order release: ${version}`);
    }
    const body = lines.join("\n").trim();
    if (!body) throw new Error(`Empty release notes: ${heading}`);
    entries.push({ body, heading, version });
  }
  return {
    draft: draft.join("\n").trim(),
    entries,
    intro: intro.trim(),
    pending,
  };
}

/**
 * Compare translated categories, number of items per category and their link targets.
 */
function noteStructure(body, chinese) {
  if (!body) return [];
  const [before, ...groups] = body.split(/^### /m);
  if (before.trim() || !groups.length)
    throw new Error("Use ### headings and bullet points in both changelogs");
  const seen = new Set();
  return groups.map((group) => {
    const [label, ...lines] = group.trim().split("\n");
    const localized = chinese ? label : sections.get(label);
    if (
      !localized ||
      ![...sections.values()].includes(localized) ||
      seen.has(localized)
    ) {
      throw new Error(`Invalid or duplicate changelog category: ${label}`);
    }
    seen.add(localized);
    const items = lines.join("\n").trim().split(/^- /m);
    if (items.shift() || items.length === 0)
      throw new Error(`Expected bullets under ${label}`);
    const links = items.map((item) => {
      if (!item.trim()) throw new Error(`Empty bullet under ${label}`);
      return Array.from(item.matchAll(/\]\(([^)]+)\)/g), (link) => {
        return link[1];
      });
    });
    return { links, localized };
  });
}

/**
 * Load and check the same inputs for local preparation, PRs and tag builds.
 */
export function readRelease(
  root = ".",
  read = (file) => {
    return readFileSync(join(root, file), "utf8");
  },
) {
  const files = {};
  for (const file of [
    ...versionFiles,
    ...changelogs,
    "src-tauri/tauri.conf.json",
  ]) {
    files[file] = read(file);
  }
  const { version } = JSON.parse(files["package.json"]);
  parseVersion(version);
  for (const file of versionFiles.slice(1)) {
    if (cargoVersion(files[file], file).version !== version)
      throw new Error(`Version mismatch in ${file}`);
  }
  const config = JSON.parse(files["src-tauri/tauri.conf.json"]);
  if (
    config.version !== "../package.json" ||
    config.bundle.createUpdaterArtifacts !== false
  ) {
    throw new Error(
      "Tauri must read ../package.json and keep updater artifacts disabled",
    );
  }

  const en = parseLog(files[changelogs[0]], "en");
  const zh = parseLog(files[changelogs[1]], "zh");
  if (en.entries.length !== zh.entries.length)
    throw new Error("Changelog version lists differ");
  for (const [index, entry] of [{ body: en.draft }, ...en.entries].entries()) {
    const translated = index === 0 ? { body: zh.draft } : zh.entries[index - 1];
    if (
      entry.heading !== translated.heading ||
      JSON.stringify(noteStructure(entry.body, false)) !==
        JSON.stringify(noteStructure(translated.body, true))
    ) {
      throw new Error(
        `English and Chinese changelogs differ for ${entry.version ?? "Unreleased"}`,
      );
    }
  }
  const last = en.entries[0]?.version;
  if (last && last !== version)
    throw new Error(
      `Latest changelog version ${last} differs from package.json ${version}`,
    );
  return { en, files, last, version, zh };
}

/**
 * Use only the matching version, never pending notes or a prefix match.
 */
export function releaseMetadata(state, tag) {
  if (tag !== `v${state.version}` || state.last !== state.version) {
    throw new Error(
      `Expected matching tag, versions and dated notes for ${tag}`,
    );
  }
  return {
    body: bilingualBody(state.en.entries[0].body, state.zh.entries[0].body),
    name: `RecoPaste ${tag}`,
    prerelease: Boolean(parseVersion(state.version).channel),
    tag_name: tag,
  };
}

export function bilingualBody(en, zh) {
  return `## 简体中文\n\n${zh}\n\n---\n\n## English\n\n${en}`;
}

/**
 * Move both reviewed drafts into matching dated sections and reset the drafts.
 */
export function prepareRelease(
  state,
  version,
  date = new Date().toISOString().slice(0, 10),
) {
  if (!state.en.draft || !state.zh.draft)
    throw new Error(
      "Write both Unreleased sections before preparing a release",
    );
  if (state.last && compareVersions(version, state.last) <= 0) {
    throw new Error(`${version} must be newer than ${state.last}`);
  }
  const changes = versionChanges(state.files, version);
  const heading = `[${version}](${repository}/releases/tag/v${version}) (${date})`;
  for (const [index, log] of [state.en, state.zh].entries()) {
    const history = log.entries.map((entry) => {
      return `## ${entry.heading}\n\n${entry.body}`;
    });
    changes[changelogs[index]] = [
      log.intro,
      `## ${log.pending}`,
      `## ${heading}`,
      log.draft,
      ...history,
    ]
      .join("\n\n")
      .concat("\n");
  }
  return changes;
}
