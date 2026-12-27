import { execSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const sizes = [16, 24, 32, 48, 64, 128, 256];
const pngOptions = sizes
  .map((size) => {
    return `--png ${size}`;
  })
  .join(" ");

execSync(`tauri icon src-tauri/assets/logo.svg ${pngOptions}`, {
  stdio: "inherit",
});

copyFileSync("src-tauri/icons/256x256.png", "src-tauri/icons/128x128@2x.png");

const frames = sizes.map((size) => {
  return readFileSync(`src-tauri/icons/${size}x${size}.png`);
});
const header = Buffer.alloc(6 + frames.length * 16);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(frames.length, 4);

let imageOffset = header.length;

for (const [index, frame] of frames.entries()) {
  const entryOffset = 6 + index * 16;
  // ICO 使用 PNG 帧，256 像素的宽高在目录项中编码为 0。
  const dimension = sizes[index] === 256 ? 0 : sizes[index];
  header[entryOffset] = dimension;
  header[entryOffset + 1] = dimension;
  header.writeUInt16LE(1, entryOffset + 4);
  header.writeUInt16LE(32, entryOffset + 6);
  header.writeUInt32LE(frame.length, entryOffset + 8);
  header.writeUInt32LE(imageOffset, entryOffset + 12);
  imageOffset += frame.length;
}

const icon = Buffer.concat([header, ...frames]);
writeFileSync("src-tauri/icons/icon.ico", icon);

const refreshBranding = process.argv.includes("--refresh-branding");
if (refreshBranding) {
  const logo = readFileSync("src-tauri/icons/256x256.png");

  writeIfChanged("src-tauri/assets/logo.png", logo);
  writeIfChanged("public/logo.png", logo);
  writeIfChanged("src-tauri/assets/tray.ico", icon);
  writeIfChanged("public/favicon.ico", icon);
} else {
  assertBrandingIsInSync(readFileSync("src-tauri/icons/256x256.png"), icon);
}

/**
 * 品牌资源仅在显式刷新且内容改变时写入，日常构建只生成忽略目录下的图标。
 */
function writeIfChanged(path: string, contents: Buffer) {
  if (existsSync(path) && readFileSync(path).equals(contents)) return;

  writeFileSync(path, contents);
}

/**
 * 普通构建不覆盖已追踪品牌文件；发现 SVG 与品牌文件不同步时直接阻止构建。
 */
function assertBrandingIsInSync(logo: Buffer, icon: Buffer) {
  const expected = new Map([
    ["src-tauri/assets/logo.png", logo],
    ["public/logo.png", logo],
    ["src-tauri/assets/tray.ico", icon],
    ["public/favicon.ico", icon],
  ]);
  const stale = [...expected.entries()]
    .filter(([path, contents]) => {
      return !existsSync(path) || !readFileSync(path).equals(contents);
    })
    .map(([path]) => path);

  if (stale.length === 0) return;

  throw new Error(
    `Branding assets are out of sync with src-tauri/assets/logo.svg: ${stale.join(", ")}. Run pnpm icon:refresh and commit the updated files.`,
  );
}
