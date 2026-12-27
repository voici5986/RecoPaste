import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";

const rootFileExtensions = new Set([
  ".cjs",
  ".html",
  ".json",
  ".jsonc",
  ".ts",
  ".mts",
  ".cts",
]);
const sharedRootFiles = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
]);

export function classifyChangedPath(file) {
  const normalized = file.replaceAll("\\", "/");
  const rootFile = !normalized.includes("/");
  const extension = path.posix.extname(normalized);
  let frontend =
    normalized.startsWith("src/") ||
    normalized.startsWith("public/") ||
    normalized.startsWith("scripts/") ||
    normalized.startsWith("tests/") ||
    normalized === "CHANGELOG.md" ||
    normalized === "CHANGELOG.zh-CN.md" ||
    (normalized.startsWith("docs/") && extension.toLowerCase() === ".md") ||
    (rootFile &&
      (rootFileExtensions.has(extension) || sharedRootFiles.has(normalized)));
  let backend =
    normalized.startsWith("src-tauri/") ||
    sharedRootFiles.has(normalized) ||
    normalized === "rust-toolchain.toml" ||
    normalized === "scripts/buildIcon.ts";

  if (normalized.startsWith(".github/workflows/")) {
    frontend = true;
    backend = true;
  }

  return { backend, frontend };
}

// Treat moves as deletion + addition so both source and destination trigger checks.
const diffOptions = ["diff", "--name-only", "--no-renames", "-z"];

function routeChanges(output) {
  const result = { backend: false, frontend: false };
  for (const file of output.split("\0")) {
    if (!file) continue;
    const route = classifyChangedPath(file);
    result.frontend ||= route.frontend;
    result.backend ||= route.backend;
  }
  return result;
}

function runSelfTest() {
  const cases = [
    ["src/locales/zh-CN/common.json", true, false],
    ["src-tauri/migrations/0002_new.sql", false, true],
    ["src-tauri/tauri.windows.conf.json", false, true],
    ["package.json", true, true],
    ["pnpm-lock.yaml", true, true],
    ["CHANGELOG.md", true, false],
    ["CHANGELOG.zh-CN.md", true, false],
    ["scripts/checkContracts.mjs", true, false],
    ["scripts/buildIcon.ts", true, true],
    [".github/workflows/pr-check.yml", true, true],
    ["rust-toolchain.toml", false, true],
    ["docs/architecture.md", true, false],
    ["docs/architecture/phase3-audit.md", true, false],
    ["docs/screenshots/example.png", false, false],
    ["README.md", false, false],
    ["tests/clipboard.test.ts", true, false],
  ];

  const failures = cases.filter(([file, frontend, backend]) => {
    const actual = routeChanges(file);
    return actual.frontend !== frontend || actual.backend !== backend;
  });

  if (failures.length > 0) {
    for (const [file] of failures) {
      process.stderr.write(`Path routing mismatch: ${file}\n`);
    }
    process.exitCode = 1;
    return;
  }

  const moves = [
    ["src/旧文件.ts\0docs/旧文件.ts\0", true, false],
    ["src-tauri/src/旧 文件.rs\0docs/旧 文件.rs\0", false, true],
    ["src/foo.ts\0src-tauri/foo.ts\0", true, true],
    ["docs/a\nsrc/foo.ts\0", false, false],
  ];
  for (const [output, frontend, backend] of moves) {
    const result = routeChanges(output);
    if (result.frontend !== frontend || result.backend !== backend) {
      throw new Error(`Unexpected routing for ${JSON.stringify(output)}`);
    }
  }
  process.stdout.write(
    `Changed-path routing checks passed (${cases.length + moves.length} cases).\n`,
  );
}

const [baseSha, outputPath] = process.argv.slice(2);

if (baseSha === "--self-test") {
  runSelfTest();
} else {
  if (!baseSha || !outputPath) {
    process.stderr.write(
      "Usage: node scripts/checkPrPaths.mjs <base-sha> <github-output>\n",
    );
    process.exitCode = 1;
  } else {
    const result = routeChanges(
      execFileSync("git", [...diffOptions, baseSha, "HEAD"], {
        encoding: "utf8",
      }),
    );

    appendFileSync(
      outputPath,
      `frontend=${result.frontend}\nbackend=${result.backend}\n`,
    );
    process.stdout.write(
      `Changed paths route frontend=${result.frontend}, backend=${result.backend}\n`,
    );
  }
}
