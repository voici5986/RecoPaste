# Release artifact verification

The release workflow keeps the existing draft-release flow. For each supported
macOS or Windows Rust target, it attaches these target-named files to the draft
and uploads them as workflow artifacts where noted:

- `SHA256SUMS-<target>.txt`: SHA-256 for each distributable bundle emitted for
  that target (`.dmg`, `.app.tar.gz`, `.exe`, `.msi.zip`, and `.nsis.zip`, when
  present). Compare each filename and digest from a trusted download before
  installing it.
- `RecoPaste-<target>-sbom.spdx.json`: SPDX JSON generated from the checked-out
  release source and dependency lockfiles by Syft. The target in the filename
  identifies the build job; this is a source/dependency SBOM, not a claim that
  Syft inspected the installer container itself.
- `install-smoke-<target>.md`: outcome and host/target architecture for the
  installation and startup smoke attempt.

The `release-verification-<target>` workflow artifact bundles the checksum,
SBOM, and smoke report together. The SBOM is also available as its own
target-named workflow artifact.

## Smoke outcomes

The smoke tool compares the runner OS and architecture with the Rust target
before execution. On a native runner it silently installs/extracts the
distributable into a temporary directory, launches the installed application,
and requires it to remain alive for eight seconds. A runner mismatch is reported
as `cross-platform-skipped` or `cross-arch-skipped`; these outcomes are not
`passed`, and no execution is claimed. The release-asset evidence upload is
gated on `status: passed`; a skipped report is retained as a workflow artifact
but cannot be mistaken for a successful verification. The current matrix routes
all four targets to their native macOS/Windows runner architecture. If runner
capacity or availability changes, a skipped report makes that limitation
explicit.

The smoke test is a startup/liveness check, not a full interactive clipboard,
permission-prompt, or data migration test. macOS checks a DMG when available,
copies its `.app` into the temporary install directory, then launches its native
executable. Windows uses the NSIS setup executable in silent per-user mode and
launches the installed application executable.

## Signing

The inspected release workflow has no macOS Developer ID/notarization or
Windows Authenticode certificate secrets/configuration. Therefore this workflow
does not sign application installers and does not require a certificate; an
unsigned build remains publishable as a draft. Updater signatures and updater
JSON remain disabled in accordance with
[`ADR 0001`](adr/0001-remove-in-app-auto-update.md). If application signing is
introduced later, configure the platform certificate/secrets as a separate
release change and add verification of the resulting signer identity.

## Local checks

Static checks can validate the evidence scripts and workflow syntax. Actual
installer installation/startup is performed by the native macOS and Windows
release runners; it cannot be established by a different host architecture.
Review the target's smoke report before promoting a draft to a published
release.
