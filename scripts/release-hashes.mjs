import { readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { bundleArguments, sha256 } from "./release-assets.mjs";

const { bundleDirectory, output, target } = bundleArguments("output");
const files = readdirSync(bundleDirectory, {
  recursive: true,
  withFileTypes: true,
})
  .filter((entry) => {
    return (
      entry.isFile() && /\.(?:exe|msi|msi\.zip|nsis\.zip)$/i.test(entry.name)
    );
  })
  .sort((left, right) => {
    return left.name.localeCompare(right.name);
  });

if (!files.length)
  throw new Error(`No release artifacts found under ${bundleDirectory}`);
const lines = [
  `# SHA256 checksums for target ${target}`,
  "# Verify listed files with a platform SHA-256 tool from the release asset directory.",
];
const names = new Set();
for (const file of files) {
  if (names.has(file.name))
    throw new Error(`Ambiguous release asset: ${file.name}`);
  names.add(file.name);
  const digest = sha256(join(file.parentPath, file.name));
  lines.push(`${digest}  ${file.name}`);
}

writeFileSync(output, `${lines.join("\n")}\n`);
process.stdout.write(
  `Wrote ${relative(process.cwd(), output)} with ${files.length} artifact(s) for ${target}\n`,
);
