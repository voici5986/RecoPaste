import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  bilingualBody,
  changelogs,
  parseVersion,
  prepareRelease,
  readRelease,
  releaseMetadata,
  repository,
  versionFiles,
} from "./release-notes.mjs";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trimEnd();
}

/**
 * Start at the configured version for the first release. Once a stable release
 * exists, default to its next patch. Beta and RC counters are independent.
 */
export function nextVersion(state, explicit, channel) {
  if (explicit && !channel) return parseVersion(explicit).version;

  const current = parseVersion(state.version);
  let base = explicit ?? current.base;
  if (!explicit && state.last && !current.channel) {
    const [major, minor, patch] = current.base.split(".");
    base = `${major}.${minor}.${Number(patch) + 1}`;
  }
  if (parseVersion(base).channel)
    throw new Error("Pass X.Y.Z as the base of --beta or --rc");
  if (!channel) return base;
  const number =
    current.channel === channel && base === current.base
      ? current.number + 1
      : 1;
  return parseVersion(`${base}-${channel}.${number}`).version;
}

/**
 * A reachable tag can belong to an inherited project with the same versions.
 * Check the package and both dated headings at the pinned Git object.
 */
function findNotesBase(entries, run) {
  const refs = run(
    "for-each-ref",
    "--merged=HEAD",
    "--format=%(refname) %(objectname)",
    "refs/tags/v*",
  );
  const tags = new Map(
    refs.split(/\r?\n/).map((line) => {
      return line.split(" ");
    }),
  );
  const files = ["package.json", ...changelogs];
  for (const { version, heading } of entries) {
    const object = tags.get(`refs/tags/v${version}`);
    if (!object) continue;
    const paths = run("ls-tree", "--name-only", object, "--", ...files);
    if (paths.split(/\r?\n/).length !== files.length) continue;

    const manifest = run("show", `${object}:package.json`);
    let pkg;
    try {
      pkg = JSON.parse(manifest);
    } catch {
      continue;
    }
    if (pkg?.name !== "reco-paste" || pkg.version !== version) continue;

    const matching = changelogs.every((file) => {
      const log = run("show", `${object}:${file}`);
      return /^## \[.+$/m.exec(log)?.[0] === `## ${heading}`;
    });
    if (matching) return { object, version };
  }
}

/**
 * Version commits can precede their tags. Without a verified history boundary,
 * prefer the curated draft or the most recent prepared release.
 */
export function suggestNotes(state, run = git) {
  if (!state.last) return bilingualBody(state.en.draft, state.zh.draft);
  const base = findNotesBase(state.en.entries, run);
  if (!base) {
    const pending = Boolean(state.en.draft);
    process.stderr.write(
      `No local RecoPaste release tag is reachable from HEAD. Showing ${pending ? "pending notes" : `prepared notes for v${state.last}`} without scanning earlier commits.\n`,
    );
    return pending
      ? bilingualBody(state.en.draft, state.zh.draft)
      : bilingualBody(state.en.entries[0].body, state.zh.entries[0].body);
  }
  if (base.version !== state.last) {
    process.stderr.write(
      `No matching local RecoPaste tag for v${state.last}. Suggesting changes since v${base.version}.\n`,
    );
  }
  const log = run(
    "log",
    "--no-merges",
    "--format=%H %s",
    `${base.object}..HEAD`,
    "--",
  );
  const groups = new Map([
    ["feat", "✨ Features"],
    ["fix", "🐛 Bug Fixes"],
    ["perf", "⚡️ Performance"],
    ["revert", "⏪ Reverts"],
  ]);
  const notes = [];
  for (const [type, title] of groups) {
    const bullets = [];
    for (const line of log.split("\n")) {
      const match = /^([0-9a-f]+) (\w+)(?:\([^)]+\))?!?: (.+)$/.exec(line);
      if (!match || match[2] !== type) continue;
      const hash = match[1];
      bullets.push(
        `- ${match[3]} ([${hash.slice(0, 7)}](${repository}/commit/${hash}))`,
      );
    }
    if (bullets.length) notes.push(`### ${title}\n\n${bullets.join("\n")}`);
  }
  return notes.join("\n\n") || `No user-facing commits since v${base.version}.`;
}

/**
 * A version commit may include pending translations, never unrelated edits.
 */
function checkWorktree(allowDrafts) {
  const paths = git("status", "--porcelain=v1", "--untracked-files=all").split(
    "\n",
  );
  for (const line of paths) {
    if (
      !line ||
      (allowDrafts && /^ M /.test(line) && changelogs.includes(line.slice(3)))
    )
      continue;
    throw new Error(`Unexpected staged or working tree change: ${line}`);
  }
}

function ensureFreeTag(tag) {
  if (git("tag", "--list", tag))
    throw new Error(`Local tag ${tag} already exists`);
}

/**
 * No path in this CLI pushes refs or contacts the GitHub Releases API.
 */
function main() {
  const flag = { type: "boolean" };
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      beta: flag,
      check: flag,
      commit: flag,
      "dry-run": flag,
      notes: flag,
      rc: flag,
      staged: flag,
      tag: flag,
      write: flag,
    },
  });
  const modes = ["check", "commit", "dry-run", "notes", "tag", "write"].filter(
    (mode) => {
      return values[mode];
    },
  );
  const channel = values.beta ? "beta" : values.rc ? "rc" : null;
  const special = values.notes || values.check || values.tag;
  if (
    positionals.length > 1 ||
    modes.length > 1 ||
    (values.staged && !values.check) ||
    (values.beta && values.rc) ||
    (channel && special) ||
    (positionals.length && (values.tag || values.notes))
  ) {
    throw new Error(
      "Use [X.Y.Z] [--beta | --rc] [--dry-run | --write | --commit], --check [--staged] [vVERSION], --tag or --notes",
    );
  }

  // An unstaged translation must not make a partial commit look complete.
  const state = values.staged
    ? readRelease(".", (file) => {
        return git("show", `:${file}`);
      })
    : readRelease();
  if (values.notes) {
    process.stdout.write(`${suggestNotes(state)}\n`);
    return;
  }
  if (values.check) {
    if (positionals.length) releaseMetadata(state, positionals[0]);
    process.stdout.write(
      `Version and bilingual changelogs verified for ${state.version}.\n`,
    );
    return;
  }
  if (values.tag) {
    const tag = `v${state.version}`;
    releaseMetadata(state, tag);
    checkWorktree(false);
    ensureFreeTag(tag);
    git("tag", "-a", tag, "-m", `Release ${tag}`, "HEAD");
    process.stdout.write(
      `Created local annotated tag ${tag}. Nothing was pushed.\n`,
    );
    return;
  }

  const version = nextVersion(state, positionals[0], channel);
  const tag = `v${version}`;
  const changes = prepareRelease(state, version);
  if (!values.write && !values.commit) {
    process.stdout.write(
      `Preview only: ${tag}\n\n${bilingualBody(state.en.draft, state.zh.draft)}\n`,
    );
    return;
  }
  if (values.commit) checkWorktree(true);
  ensureFreeTag(tag);
  for (const [file, text] of Object.entries(changes)) writeFileSync(file, text);
  releaseMetadata(readRelease(), tag);
  if (values.commit) {
    git(
      "commit",
      "--only",
      "-m",
      `chore: release ${tag}`,
      "--",
      ...versionFiles,
      ...changelogs,
    );
  }
  process.stdout.write(
    `${values.commit ? "Committed" : "Prepared"} ${tag} locally. No tag created or pushed.\n`,
  );
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
