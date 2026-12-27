import type { Configuration } from "lint-staged";

const config: Configuration = {
  "{CHANGELOG.md,CHANGELOG.zh-CN.md,package.json,src-tauri/Cargo.toml,src-tauri/Cargo.lock,src-tauri/tauri.conf.json}":
    () => {
      return "node scripts/release.mjs --check --staged";
    },
  "**/*.{ts,tsx,js,mjs,jsx,json,jsonc,css,html,md}": [
    "biome check --write --no-errors-on-unmatched",
  ],
  "src-tauri/**/*.{rs,toml,lock}": () => {
    return [
      "cargo fmt --manifest-path src-tauri/Cargo.toml --all",
      "cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --all-features -- -D warnings",
    ];
  },
};

export default config;
