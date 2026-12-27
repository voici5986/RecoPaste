<div align="center">
  <img src="./public/logo.png" alt="RecoPaste logo" width="88" height="88" />

# RecoPaste

**A private, local-first clipboard history manager for Windows.**

[Download](https://github.com/voici5986/RecoPaste/releases) ·
[简体中文](./README.zh-CN.md) ·
[Contributing](./CONTRIBUTING.md)

  <img alt="Windows only" src="https://img.shields.io/badge/Platform-Windows%20only-0078D4?style=flat-square&logo=windows&logoColor=white" />
  <img alt="Rust-first" src="https://img.shields.io/badge/Rust-first-DEA584?style=flat-square&logo=rust&logoColor=white" />
  <img alt="Tauri v2" src="https://img.shields.io/badge/desktop-Tauri%20v2-24c8db?style=flat-square" />
</div>

RecoPaste keeps the things you copy close at hand. Find text, images, files, and rich-text snippets in your history, then search, organize, preview, and paste them when you need them. Clipboard history and app settings are stored locally on your PC.

> **Platform:** RecoPaste supports Windows only. macOS and Linux are not supported.

## Install

1. Open the [Releases page](https://github.com/voici5986/RecoPaste/releases).
2. Download the Windows installer matching your device architecture (`x64` or `ARM64`).
3. Run the installer and open RecoPaste.

Installers are currently unsigned. You can [verify the SHA-256 checksum](./docs/release-verification.md#verify-a-download) before installation.

The default shortcuts are `Alt+Shift+C` to open clipboard history and `Alt+Shift+X` to open preferences. You can change them in preferences. RecoPaste does not update itself in the background; download new versions from Releases.

## What you can do

- **Keep useful history:** capture plain text, HTML, RTF, images, files, and folders.
- **Find items quickly:** search clipboard text and notes, or filter by content type and source app.
- **Stay in control:** pin and favorite items, add notes, create groups, and choose how history is retained. Recent use moves an item to the top.
- **Preview and reuse** text, images, and files. Copy, paste, paste as plain text, open links, reveal files in Explorer, or drag items into other apps.
- **Switch text views** in the preview window. Original text is the default. Enable automatic detection in preferences or choose Markdown or code for the current item. HTML and RTF items also support Markdown when their plain text still contains the markup. Switching views leaves the paste format intact.
- **Save reusable clips:** keep plain text, Markdown, and code snippets outside automatic history cleanup. Add template fields with `{{name}}`, plus the current date or time. Recognized sensitive clips have their previews hidden and are excluded from plain backups; the local database is not encrypted.
- **Find and use saved clips** by searching for their name or content. Edit, copy, or paste them into the previously active app.
- **Protect sensitive content:** RecoPaste skips recognized high-risk values such as private keys, service tokens, AWS credentials, and JWTs by default. This behavior can be changed in preferences.
- **Back up history and clips:** export and import `.recopastebak` files, including encrypted backups. Plain backups exclude recognized sensitive history items and saved clips.

## Move from EcoPaste

RecoPaste is an independently maintained project derived from [EcoPaste](https://github.com/ayangweb/EcoPaste). It follows a separate Windows-focused roadmap and continues development with a Rust-first Tauri v2 architecture. You can import an EcoPaste `.ecopastebak` backup from RecoPaste preferences. Choose **Merge** to keep existing history or **Overwrite** to replace it. Import preserves RecoPaste's local startup, administrator, shortcut, and onboarding settings.

RecoPaste uses its own data directory and release process. It does not scan EcoPaste databases or use EcoPaste's update service. If both apps are running, each may capture the same clipboard activity.

## Build from source

See the [contribution guide](./CONTRIBUTING.md) for prerequisites and development details.

```bash
pnpm install
pnpm tauri dev
```

Build a Windows installer with:

```bash
pnpm tauri build
```

## Project and license

RecoPaste uses a Rust-first [Tauri v2](https://tauri.app/) architecture, with React for the desktop interface. It is distributed under the [Apache License 2.0](./LICENSE).
