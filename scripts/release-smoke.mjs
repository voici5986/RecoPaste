import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

  for (const key of ["target", "bundle-dir", "report"]) {
    if (!values.has(key)) {
      throw new Error(`Missing required argument: --${key}`);
    }
  }

  return values;
}

function expectedArchitecture(target) {
  if (target.startsWith("aarch64-")) return "arm64";
  if (target.startsWith("x86_64-")) return "x64";

  throw new Error(`Unsupported target architecture: ${target}`);
}

function hostPlatform(target) {
  if (target.endsWith("-apple-darwin")) return "darwin";
  if (target.endsWith("-pc-windows-msvc")) return "win32";

  throw new Error(`Unsupported target platform: ${target}`);
}

function run(command, args, timeout = 120000) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: "inherit",
    timeout,
    windowsHide: false,
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status}`);
  }
}

function findFile(directory, predicate) {
  const entries = readdirSync(directory, { withFileTypes: true });

  for (const entry of entries) {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      const nested = findFile(path, predicate);
      if (nested) return nested;
      continue;
    }

    if (entry.isFile() && predicate(entry.name)) return path;
  }

  return null;
}

function findDirectory(directory, predicate) {
  const entries = readdirSync(directory, { withFileTypes: true });

  for (const entry of entries) {
    const path = join(directory, entry.name);

    if (entry.isDirectory() && predicate(entry.name)) return path;
    if (entry.isDirectory()) {
      const nested = findDirectory(path, predicate);
      if (nested) return nested;
    }
  }

  return null;
}

/**
 * Observe exit before signalling so even an immediate exit is recorded.
 */
async function checkApplication(child) {
  let error;
  let exit;
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      exit = { code, signal };
      resolve();
    });
  });
  const failed = new Promise((resolve) => {
    child.on("error", (cause) => {
      error ??= cause;
      resolve();
    });
  });

  await waitAtMost(Promise.race([exited, failed]), 8000);
  if (exit) {
    throw (
      error ??
      new Error(
        `application exited during smoke window: code=${exit.code}, signal=${exit.signal}`,
      )
    );
  }
  if (!child.pid) throw error ?? new Error("application did not start");

  try {
    if (process.platform === "win32") {
      run("taskkill", ["/PID", String(child.pid), "/T", "/F"], 10000);
    } else {
      child.kill("SIGTERM");
    }
  } catch (cause) {
    error ??= cause;
  }

  await waitAtMost(exited, 5000);
  if (!exit) {
    try {
      child.kill("SIGKILL");
      await waitAtMost(exited, 5000);
    } finally {
      if (!exit) child.unref();
    }
  }
  if (!exit) {
    throw new Error(`application did not exit: pid=${child.pid}`, {
      cause: error,
    });
  }
  if (error) throw error;
}

/**
 * Clear the deadline when the child exits so it cannot keep Node alive.
 */
async function waitAtMost(promise, milliseconds) {
  let timer;
  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function removeTemporaryDirectory(directory) {
  rmSync(directory, {
    force: true,
    maxRetries: 5,
    recursive: true,
    retryDelay: 200,
  });
}

function writeReport(path, report) {
  const lines = [
    `# Install/start smoke: ${report.target}`,
    "",
    `- status: ${report.status}`,
    `- target: ${report.target}`,
    `- host platform: ${report.hostPlatform}`,
    `- host architecture: ${report.hostArchitecture}`,
    `- expected architecture: ${report.expectedArchitecture}`,
    `- details: ${report.details}`,
    "",
  ];

  writeFileSync(path, lines.join("\n"), "utf8");
}

function writeGitHubOutput(status) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;

  writeFileSync(outputPath, `status=${status}\n`, {
    encoding: "utf8",
    flag: "a",
  });
}

async function runMacSmoke(bundleDirectory, report) {
  const dmg = findFile(bundleDirectory, (name) => name.endsWith(".dmg"));
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "recopaste-smoke-"));
  const installDirectory = join(temporaryDirectory, "installed");
  const mountDirectory = join(temporaryDirectory, "mounted");
  let mounted = false;

  try {
    run("mkdir", ["-p", installDirectory, mountDirectory]);

    let appPath;
    if (dmg) {
      run("hdiutil", [
        "attach",
        dmg,
        "-nobrowse",
        "-readonly",
        "-mountpoint",
        mountDirectory,
      ]);
      mounted = true;
      appPath = findDirectory(mountDirectory, (name) => name.endsWith(".app"));
    } else {
      appPath = findDirectory(bundleDirectory, (name) => name.endsWith(".app"));
    }

    if (!appPath) throw new Error("No macOS .app bundle found");

    const installedApp = join(installDirectory, "RecoPaste.app");
    run("ditto", [appPath, installedApp]);

    const executable = findFile(
      join(installedApp, "Contents", "MacOS"),
      () => true,
    );
    if (!executable) throw new Error("No executable found inside .app bundle");

    const child = spawn(executable, [], {
      detached: false,
      stdio: "ignore",
    });

    await checkApplication(child);
  } finally {
    if (mounted) {
      run("hdiutil", ["detach", mountDirectory, "-force"]);
    }
    removeTemporaryDirectory(temporaryDirectory);
  }

  report.details =
    "copied .app from DMG/bundle and kept the native executable alive for 8s";
}

async function runWindowsSmoke(bundleDirectory, report) {
  const installer = findFile(bundleDirectory, (name) => {
    const lowerName = name.toLowerCase();
    return lowerName.endsWith(".exe") && lowerName.includes("setup");
  });
  if (!installer) throw new Error("No NSIS setup executable found");

  const temporaryDirectory = mkdtempSync(join(tmpdir(), "recopaste-smoke-"));
  const installDirectory = join(temporaryDirectory, "installed");

  try {
    run(installer, ["/S", `/D=${installDirectory}`]);

    const executable = findFile(installDirectory, (name) => {
      const lowerName = name.toLowerCase();
      return lowerName.endsWith(".exe") && !lowerName.includes("unins");
    });
    if (!executable)
      throw new Error("No installed application executable found");

    const child = spawn(executable, [], {
      detached: false,
      stdio: "ignore",
      windowsHide: true,
    });

    await checkApplication(child);
  } finally {
    removeTemporaryDirectory(temporaryDirectory);
  }

  report.details =
    "installed with NSIS silent mode and kept the native executable alive for 8s";
}

const argumentsMap = parseArguments(process.argv.slice(2));
const target = argumentsMap.get("target");
const bundleDirectory = argumentsMap.get("bundle-dir");
const reportPath = argumentsMap.get("report");
const expected = expectedArchitecture(target);
const expectedPlatform = hostPlatform(target);
const report = {
  details: "not run",
  expectedArchitecture: expected,
  hostArchitecture: process.arch,
  hostPlatform: process.platform,
  status: "failed",
  target,
};

try {
  if (process.platform !== expectedPlatform) {
    report.status = "cross-platform-skipped";
    report.details = `target requires ${expectedPlatform}; runner is ${process.platform}`;
  } else if (process.arch !== expected) {
    report.status = "cross-arch-skipped";
    report.details = `target requires ${expected}; runner is ${process.arch}; no execution was attempted`;
  } else {
    if (expectedPlatform === "darwin") {
      await runMacSmoke(bundleDirectory, report);
    } else {
      await runWindowsSmoke(bundleDirectory, report);
    }
    report.status = "passed";
  }

  writeReport(reportPath, report);
  writeGitHubOutput(report.status);
} catch (error) {
  report.status = "failed";
  report.details = error instanceof Error ? error.message : String(error);
  writeReport(reportPath, report);
  writeGitHubOutput(report.status);
  throw error;
}
