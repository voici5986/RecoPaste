import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  lstatSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readRelease } from "./release-notes.mjs";

export const targets = new Map([
  ["x86_64-pc-windows-msvc", "x64"],
  ["aarch64-pc-windows-msvc", "arm64"],
]);
export const smokeWindowMs = 8000;

function targetArchitecture(target) {
  const arch = targets.get(target);
  if (!arch) throw new Error(`Unsupported Windows release target: ${target}`);
  return arch;
}

/**
 * Hashing and smoke testing must use the same Windows target and bundle root.
 */
export function bundleArguments(outputOption) {
  const value = { type: "string" };
  const { values } = parseArgs({
    options: { "bundle-dir": value, [outputOption]: value, target: value },
  });
  for (const key of ["target", "bundle-dir", outputOption]) {
    if (!values[key]) throw new Error(`Missing required argument: --${key}`);
  }
  return {
    arch: targetArchitecture(values.target),
    bundleDirectory: resolve(values["bundle-dir"]),
    output: resolve(values[outputOption]),
    target: values.target,
  };
}

export function installerName(version, arch) {
  return `RecoPaste_${version}_${arch}-setup.exe`;
}

/**
 * Stage only this build's exact filename. Cached bundle directories can
 * contain installers from older versions or a different architecture.
 */
function stageInstaller(version, target) {
  const name = installerName(version, targetArchitecture(target));
  const folder = join(
    "src-tauri",
    "target",
    target,
    "release",
    "bundle",
    "nsis",
  );
  const found = readdirSync(folder, { withFileTypes: true }).some((entry) => {
    return entry.isFile() && entry.name === name;
  });
  if (!found) throw new Error(`Missing NSIS installer: ${name}`);
  copyFileSync(
    join(folder, name),
    join("release-assets", name),
    constants.COPYFILE_EXCL,
  );
  process.stdout.write(`Staged ${name} for ${target}.\n`);
}

export function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * The NSIS bootstrapper itself may be 32-bit. Check the installed app instead.
 */
export function checkMachine(executable, arch) {
  const bytes = readFileSync(executable);
  if (bytes.toString("ascii", 0, 2) !== "MZ")
    throw new Error("Invalid Windows executable");
  const pe = bytes.readUInt32LE(0x3c);
  const machine = arch === "x64" ? 0x8664 : 0xaa64;
  if (
    bytes.readUInt32LE(pe) !== 0x4550 ||
    bytes.readUInt16LE(pe + 4) !== machine
  ) {
    throw new Error(
      `Installed RecoPaste.exe is not a native ${arch} executable`,
    );
  }
}

/**
 * Bind a passing native smoke run to this exact installer.
 */
function checkSmoke(report, target, arch, digest) {
  const lines = report.split(/\r?\n/);

  /**
   * Require exactly one well-formed value so conflicting lines cannot pass.
   */
  function readField(field) {
    const prefix = `- ${field}:`;
    const matches = lines.filter((line) => {
      return line.startsWith(prefix);
    });
    if (matches.length !== 1 || !matches[0].startsWith(`${prefix} `)) {
      throw new Error(`Invalid smoke report for ${target}: ${field}`);
    }
    return matches[0].slice(prefix.length + 1);
  }

  for (const [field, value] of [
    ["status", "passed"],
    ["target", target],
    ["host platform", "win32"],
    ["host architecture", arch],
    ["expected architecture", arch],
    ["installer SHA256", digest],
  ]) {
    if (readField(field) !== value) {
      throw new Error(`Invalid smoke report for ${target}: ${field}`);
    }
  }
  const runtime = readField("observed runtime (ms)");
  if (
    !/^\d+$/.test(runtime) ||
    !Number.isSafeInteger(Number(runtime)) ||
    Number(runtime) < smokeWindowMs
  ) {
    throw new Error(`Invalid smoke report for ${target}: observed runtime`);
  }
}

/**
 * Run the same checks on the native builder and on the downloaded artifacts.
 */
function readTargetAssets(folder, version, target) {
  const arch = targetArchitecture(target);
  const installer = installerName(version, arch);
  const manifest = `SHA256SUMS-${target}.txt`;
  const smoke = `install-smoke-${target}.md`;
  const sbom = `RecoPaste-${target}-sbom.spdx.json`;
  const names = [installer, manifest, smoke, sbom];
  if (readdirSync(folder).length !== names.length)
    throw new Error(`Unexpected asset count for ${target}`);
  const targetAssets = names.map((name) => {
    const path = join(folder, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || !stat.size)
      throw new Error(`Missing or empty asset: ${name}`);
    return { digest: `sha256:${sha256(path)}`, name, path, size: stat.size };
  });
  const digest = targetAssets[0].digest.slice("sha256:".length);
  const sums = readFileSync(join(folder, manifest), "utf8")
    .split(/\r?\n/)
    .filter((line) => {
      return line.trim() && !line.startsWith("#");
    });
  if (sums.length !== 1 || sums[0] !== `${digest}  ${installer}`) {
    throw new Error(`Wrong SHA256 or installer name for ${target}`);
  }
  checkSmoke(readFileSync(join(folder, smoke), "utf8"), target, arch, digest);
  const spdx = JSON.parse(readFileSync(join(folder, sbom), "utf8"));
  if (
    !/^SPDX-2\.\d+$/.test(spdx.spdxVersion) ||
    !Array.isArray(spdx.packages) ||
    !spdx.packages.length
  ) {
    throw new Error(`Invalid SPDX SBOM for ${target}`);
  }
  return targetAssets;
}

/**
 * Validate both architectures before changing any draft assets.
 */
export function readAssets(directory, version) {
  const folders = readdirSync(directory, { withFileTypes: true });
  if (folders.length !== targets.size) {
    throw new Error(
      "Expected exactly the x64 and ARM64 verification directories",
    );
  }
  const assets = [...targets.keys()].flatMap((target) => {
    const name = `release-verification-${target}`;
    if (
      !folders.some((entry) => {
        return entry.isDirectory() && entry.name === name;
      })
    )
      throw new Error(`Missing verification directory: ${name}`);
    return readTargetAssets(join(directory, name), version, target);
  });
  const inventories = assets.filter((asset) => {
    return asset.name.endsWith("-sbom.spdx.json");
  });
  if (
    inventories.some((asset) => {
      return asset.digest !== inventories[0].digest;
    })
  )
    throw new Error("The source SBOM differs between targets");
  return assets;
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { all: { type: "boolean" }, stage: { type: "string" } },
  });
  if (positionals.length + Object.keys(values).length !== 1)
    throw new Error("Expected <target>, --stage <target> or --all");
  const { version } = readRelease();
  if (values.stage != null) {
    stageInstaller(version, values.stage);
  } else {
    const target = positionals[0];
    const assets = values.all
      ? readAssets("release-artifacts", version)
      : readTargetAssets("release-assets", version, target);
    process.stdout.write(
      `Validated ${assets.length} files for ${values.all ? "Windows x64 and ARM64" : target} at v${version}.\n`,
    );
  }
}
