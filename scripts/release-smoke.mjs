import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundleArguments,
  checkMachine,
  installerName,
  sha256,
  smokeWindowMs,
} from "./release-assets.mjs";
import { readRelease } from "./release-notes.mjs";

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

/**
 * Observe exit before signalling so even an immediate exit is recorded.
 */
export async function checkApplication(child, report) {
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

  const stopped = Promise.race([exited, failed]);
  const start = performance.now();
  report.observedMs = 0;
  while (!exit && !error && report.observedMs < smokeWindowMs) {
    await waitAtMost(stopped, smokeWindowMs - report.observedMs);
    report.observedMs = Math.floor(performance.now() - start);
  }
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
    run("taskkill", ["/PID", String(child.pid), "/T", "/F"], 10000);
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

export function writeReport(path, report) {
  const lines = [
    `# Install/start smoke: ${report.target}`,
    "",
    `- status: ${report.status}`,
    `- target: ${report.target}`,
    `- host platform: ${report.hostPlatform}`,
    `- host architecture: ${report.hostArchitecture}`,
    `- expected architecture: ${report.expectedArchitecture}`,
    `- observed runtime (ms): ${report.observedMs ?? "unavailable"}`,
    `- installer SHA256: ${report.digest ?? "unavailable"}`,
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

/**
 * Install the verified bundle in a fresh directory on a disposable runner,
 * check the native app and clean up the installation even on startup failure.
 */
async function runWindowsSmoke(bundleDirectory, report) {
  const name = installerName(
    readRelease().version,
    report.expectedArchitecture,
  );
  const installers = readdirSync(bundleDirectory, {
    recursive: true,
    withFileTypes: true,
  }).filter((entry) => {
    return entry.isFile() && entry.name === name;
  });
  if (installers.length !== 1)
    throw new Error("Expected one native NSIS setup executable");
  const installer = join(installers[0].parentPath, name);
  report.digest = sha256(installer);

  const temporaryDirectory = mkdtempSync(join(tmpdir(), "recopaste-smoke-"));
  const installDirectory = join(temporaryDirectory, "installed");

  try {
    run(installer, ["/S", "/CurrentUser", `/D=${installDirectory}`]);

    const executable = join(installDirectory, "RecoPaste.exe");
    checkMachine(executable, report.expectedArchitecture);

    const child = spawn(executable, [], {
      detached: false,
      stdio: "ignore",
      windowsHide: true,
    });

    await checkApplication(child, report);
  } finally {
    removeTemporaryDirectory(temporaryDirectory);
  }

  report.details =
    "silent NSIS installation and native application startup passed";
}

/**
 * NSIS writes shortcuts and registry keys outside /D. RecoPaste also opens
 * its normal profile, so deleting the temporary directory cannot isolate it.
 */
async function main() {
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    process.env.RUNNER_OS !== "Windows"
  ) {
    throw new Error(
      "Installation requires a disposable GitHub-hosted Windows runner. Use Release CI with publish unchecked. A local install can modify shortcuts, registry entries and the RecoPaste profile.",
    );
  }

  const {
    arch: expected,
    bundleDirectory,
    output: reportPath,
    target,
  } = bundleArguments("report");
  const report = {
    details: "not run",
    expectedArchitecture: expected,
    hostArchitecture: process.arch,
    hostPlatform: process.platform,
    status: "failed",
    target,
  };

  try {
    if (process.platform !== "win32") {
      report.status = "cross-platform-skipped";
      report.details = `target requires Windows; runner is ${process.platform}`;
    } else if (process.arch !== expected) {
      report.status = "cross-arch-skipped";
      report.details = `target requires ${expected}; runner is ${process.arch}; no execution was attempted`;
    } else {
      await runWindowsSmoke(bundleDirectory, report);
      report.status = "passed";
    }
  } catch (error) {
    report.status = "failed";
    report.details = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    writeReport(reportPath, report);
    writeGitHubOutput(report.status);
    if (report.status !== "passed") process.exitCode = 1;
  }
}

if (import.meta.main) await main();
