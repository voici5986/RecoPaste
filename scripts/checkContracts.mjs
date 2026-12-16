import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];

function addError(message) {
  errors.push(message);
}

async function readJson(path, description) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    addError(`${description}: ${error.message}`);
    return null;
  }
}

async function listFiles(directory, extension) {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => entry.name)
    .sort();
}

function flattenKeys(value, prefix = "") {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return prefix ? [prefix] : [];
  }

  return Object.entries(value).flatMap(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return flattenKeys(child, path);
  });
}

async function checkLocaleParity() {
  const localesRoot = join(root, "src", "locales");
  const zhRoot = join(localesRoot, "zh-CN");
  const enRoot = join(localesRoot, "en-US");
  const [zhFiles, enFiles] = await Promise.all([
    listFiles(zhRoot, ".json"),
    listFiles(enRoot, ".json"),
  ]);

  for (const missing of zhFiles.filter((file) => !enFiles.includes(file))) {
    addError(`i18n namespace ${missing} is missing from en-US`);
  }
  for (const missing of enFiles.filter((file) => !zhFiles.includes(file))) {
    addError(`i18n namespace ${missing} is missing from zh-CN`);
  }

  for (const namespace of zhFiles.filter((file) => enFiles.includes(file))) {
    const [zh, en] = await Promise.all([
      readJson(join(zhRoot, namespace), `zh-CN/${namespace}`),
      readJson(join(enRoot, namespace), `en-US/${namespace}`),
    ]);
    if (!zh || !en) {
      continue;
    }

    const zhKeys = flattenKeys(zh);
    const enKeys = flattenKeys(en);
    const missingInEn = zhKeys.filter((key) => !enKeys.includes(key));
    const missingInZh = enKeys.filter((key) => !zhKeys.includes(key));

    if (missingInEn.length > 0) {
      addError(
        `${namespace}: en-US is missing keys: ${missingInEn.join(", ")}`,
      );
    }
    if (missingInZh.length > 0) {
      addError(
        `${namespace}: zh-CN is missing keys: ${missingInZh.join(", ")}`,
      );
    }
  }
}

function readConstantValues(source, constantName) {
  const startToken = `export const ${constantName} = {`;
  const start = source.indexOf(startToken);
  if (start === -1) {
    addError(`missing frontend contract constant ${constantName}`);
    return [];
  }

  const bodyStart = start + startToken.length;
  const bodyEnd = source.indexOf("} as const", bodyStart);
  if (bodyEnd === -1) {
    addError(`unterminated frontend contract constant ${constantName}`);
    return [];
  }

  const body = source.slice(bodyStart, bodyEnd);
  const values = [...body.matchAll(/\b[A-Z][A-Z0-9_]*:\s*"([^"]+)"/g)].map(
    (match) => match[1],
  );
  const duplicates = values.filter(
    (value, index) => values.indexOf(value) !== index,
  );

  if (duplicates.length > 0) {
    addError(
      `${constantName} contains duplicate values: ${[...new Set(duplicates)].join(", ")}`,
    );
  }

  return values;
}

async function listRustFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        return listRustFiles(path);
      }
      return entry.isFile() && entry.name.endsWith(".rs") ? [path] : [];
    }),
  );
  return nested.flat();
}

async function checkIpcContracts() {
  const [commandsSource, eventsSource, libSource, rustPaths] =
    await Promise.all([
      readFile(join(root, "src", "constants", "commands.ts"), "utf8"),
      readFile(join(root, "src", "constants", "events.ts"), "utf8"),
      readFile(join(root, "src-tauri", "src", "lib.rs"), "utf8"),
      listRustFiles(join(root, "src-tauri", "src")),
    ]);
  const rustSources = await Promise.all(
    rustPaths.map((path) => readFile(path, "utf8")),
  );
  const commands = readConstantValues(commandsSource, "TAURI_COMMAND");
  const events = readConstantValues(eventsSource, "TAURI_EVENT");
  const handler =
    libSource.match(/generate_handler!\s*\[([\s\S]*?)\]/)?.[1] ?? "";
  const handlerCommands = handler
    .split(",")
    .map((entry) => entry.trim().split("::").at(-1))
    .filter((command) => command && /^[a-z][a-z0-9_]*$/.test(command));
  const rustCommandNames = rustSources.flatMap((source) =>
    [
      ...source.matchAll(
        /#\[tauri::command(?:\([^\]]*\))?\]\s*(?:(?:#\[[^\]]*\]\s*)*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-z][a-z0-9_]+)/g,
      ),
    ].map((match) => match[1]),
  );
  const uniqueHandlerCommands = [...new Set(handlerCommands)];
  const uniqueRustCommands = [...new Set(rustCommandNames)];

  for (const command of uniqueRustCommands) {
    if (!uniqueHandlerCommands.includes(command)) {
      addError(`Rust command ${command} is missing from generate_handler!`);
    }
  }
  for (const command of uniqueHandlerCommands) {
    if (!uniqueRustCommands.includes(command)) {
      addError(
        `generate_handler! command ${command} has no Rust #[tauri::command]`,
      );
    }
  }
  for (const command of commands) {
    if (!uniqueHandlerCommands.includes(command)) {
      addError(
        `TAURI_COMMAND ${command} is missing from the Tauri invoke handler`,
      );
    }
  }

  const rustEventsSource = await readFile(
    join(root, "src-tauri", "src", "core", "events.rs"),
    "utf8",
  );
  const rustEvents = [
    ...rustEventsSource.matchAll(
      /pub\s+const\s+[A-Z][A-Z0-9_]*_EVENT:\s*&str\s*=\s*"([^"]+)"/g,
    ),
  ].map((match) => match[1]);
  const duplicateRustEvents = rustEvents.filter(
    (event, index) => rustEvents.indexOf(event) !== index,
  );
  if (duplicateRustEvents.length > 0) {
    addError(
      `Rust core/events.rs contains duplicate values: ${[...new Set(duplicateRustEvents)].join(", ")}`,
    );
  }
  const uniqueRustEvents = [...new Set(rustEvents)];

  for (const event of events) {
    if (!/^[a-z][a-z0-9-]*:\/\/[a-z][a-z0-9-]*$/.test(event)) {
      addError(`TAURI_EVENT ${event} does not use domain://action naming`);
    }
    if (!uniqueRustEvents.includes(event)) {
      addError(`TAURI_EVENT ${event} is missing from Rust core/events.rs`);
    }
  }
  for (const event of uniqueRustEvents) {
    if (!events.includes(event)) {
      addError(`Rust event ${event} is missing from src/constants/events.ts`);
    }
  }
  for (const sourcePath of rustPaths) {
    if (sourcePath.replaceAll("\\", "/").endsWith("core/events.rs")) {
      continue;
    }
    const source = await readFile(sourcePath, "utf8");
    if (/["']([a-z][a-z0-9-]*:\/\/[a-z][a-z0-9-]*)["']/.test(source)) {
      addError(`event string literal outside core/events.rs: ${sourcePath}`);
    }
  }
}

async function checkMigrations() {
  const migrationsRoot = join(root, "src-tauri", "migrations");
  const files = await listFiles(migrationsRoot, ".sql");
  const versions = [];

  for (const file of files) {
    const match = file.match(/^(\d{4,})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/);
    if (!match) {
      addError(
        `migration filename must be <version>_<description>.sql: ${file}`,
      );
      continue;
    }

    const version = BigInt(match[1]);
    if (versions.some((entry) => entry.version === version)) {
      addError(`migration version ${version} is duplicated`);
    }
    versions.push({ file, version });

    const sql = await readFile(join(migrationsRoot, file), "utf8");
    if (!sql.trim()) {
      addError(`migration is empty: ${file}`);
    }
  }

  const sortedVersions = [...versions].sort((left, right) =>
    left.version < right.version ? -1 : left.version > right.version ? 1 : 0,
  );
  if (versions.some((entry, index) => entry !== sortedVersions[index])) {
    addError("migration files are not ordered by version");
  }

  const initSource = await readFile(
    join(root, "src-tauri", "src", "db", "init.rs"),
    "utf8",
  );
  if (!initSource.includes('sqlx::migrate!("./migrations")')) {
    addError(
      "database initialization does not register the migrations directory",
    );
  }
}

async function checkTauriConfig() {
  const configRoot = join(root, "src-tauri");
  const base = await readJson(
    join(configRoot, "tauri.conf.json"),
    "tauri.conf.json",
  );
  const platformConfigs = await Promise.all([
    readJson(
      join(configRoot, "tauri.macos.conf.json"),
      "tauri.macos.conf.json",
    ),
    readJson(
      join(configRoot, "tauri.windows.conf.json"),
      "tauri.windows.conf.json",
    ),
  ]);

  if (!base) {
    return;
  }

  for (const [index, config] of platformConfigs.entries()) {
    if (!config) {
      continue;
    }
    if (config.identifier !== base.identifier) {
      addError(
        `platform config ${index === 0 ? "macos" : "windows"} changes the app identifier`,
      );
    }
    for (const resource of config.bundle?.resources ?? []) {
      if (!(await exists(join(configRoot, resource)))) {
        addError(`platform config references missing resource: ${resource}`);
      }
    }
  }

  for (const resource of base.bundle?.resources ?? []) {
    if (!(await exists(join(configRoot, resource)))) {
      addError(`tauri.conf.json references missing resource: ${resource}`);
    }
  }

  if (await exists(join(configRoot, "tauri.linux.conf.json"))) {
    addError(
      "Linux Tauri config is unsupported; only macOS and Windows are targeted",
    );
  }
}

async function exists(path) {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

await Promise.all([
  checkLocaleParity(),
  checkIpcContracts(),
  checkMigrations(),
  checkTauriConfig(),
]);

if (errors.length > 0) {
  process.stderr.write(`CI contract checks found ${errors.length} issue(s):\n`);
  for (const error of errors) {
    process.stderr.write(`- ${error}\n`);
  }
  process.exitCode = 1;
} else {
  process.stdout.write(
    "i18n, IPC, migration, and Tauri config contracts are valid.\n",
  );
}
