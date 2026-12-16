import { execSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const sizes = [16, 24, 32, 48, 64, 128, 256];
const pngOptions = sizes
  .map((size) => {
    return `--png ${size}`;
  })
  .join(" ");

execSync(`tauri icon src-tauri/assets/logo.png ${pngOptions}`, {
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

writeFileSync("src-tauri/icons/icon.ico", Buffer.concat([header, ...frames]));
