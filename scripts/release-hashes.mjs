import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";

const RELEASE_SUFFIXES = [
  ".app.tar.gz",
  ".dmg",
  ".exe",
  ".msi",
  ".msi.zip",
  ".nsis.zip",
];

function parseArguments(argv) {
  const values = new Map();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) {
      throw new Error(`Unexpected argument: ${argument}`);
    }

    const key = argument.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }

    values.set(key, value);
    index += 1;
  }

  for (const key of ["target", "bundle-dir", "output"]) {
    if (!values.has(key)) {
      throw new Error(`Missing required argument: --${key}`);
    }
  }

  return values;
}

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      // The macOS .app directory is not itself a release asset. The Tauri
      // action packages it as .app.tar.gz before uploading it.
      if (entry.name.endsWith(".app")) continue;

      files.push(...(await walk(path)));
      continue;
    }

    if (entry.isFile()) files.push(path);
  }

  return files;
}

function isReleaseAsset(path) {
  const name = basename(path).toLowerCase();

  if (name.endsWith(".sig")) return false;

  return RELEASE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

async function sha256(path) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);

    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

const argumentsMap = parseArguments(process.argv.slice(2));
const target = argumentsMap.get("target");
const bundleDirectory = resolve(argumentsMap.get("bundle-dir"));
const output = resolve(argumentsMap.get("output"));

const bundleStats = await stat(bundleDirectory);
if (!bundleStats.isDirectory()) {
  throw new Error(`Bundle directory is not a directory: ${bundleDirectory}`);
}

const files = (await walk(bundleDirectory))
  .filter(isReleaseAsset)
  .sort((left, right) => left.localeCompare(right));

if (files.length === 0) {
  throw new Error(`No release artifacts found under ${bundleDirectory}`);
}

const lines = [
  `# SHA256 checksums for target ${target}`,
  "# Verify listed files with a platform SHA-256 tool from the release asset directory.",
  ...(await Promise.all(
    files.map(async (path) => {
      const digest = await sha256(path);
      return `${digest}  ${basename(path)}`;
    }),
  )),
  "",
];

await writeFile(output, `${lines.join("\n")}`, "utf8");

process.stdout.write(
  `Wrote ${relative(process.cwd(), output)} with ${files.length} artifact(s) for ${target}\n`,
);
