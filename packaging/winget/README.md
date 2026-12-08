# WinGet packaging (`OoklaArielRide.HarnessManager`)

> [!NOTE]
> **Status: Template / Planned.** The installer manifest currently uses `<SHA256_PLACEHOLDER>` and is not yet published to `microsoft/winget-pkgs`. Publication awaits a future release that attaches Windows portable `.zip` / Node.js Single Executable Application (`hm.exe`) release assets. Until then, install on Windows with [`scripts/install.ps1`](../../scripts/install.ps1) or `npm` (see the root [README](../../README.md#quick-install)).

This directory contains WinGet 1.6 multi-file manifest templates for publishing Harness Manager (`hm`) to [`microsoft/winget-pkgs`](https://github.com/microsoft/winget-pkgs):

- `manifests/OoklaArielRide.HarnessManager.yaml`: version manifest
- `manifests/OoklaArielRide.HarnessManager.locale.en-US.yaml`: default locale metadata manifest
- `manifests/OoklaArielRide.HarnessManager.installer.yaml`: installer manifest (template with `<SHA256_PLACEHOLDER>`)

## Prerequisites Before Submitting

WinGet `NestedInstallerType: portable` requires a `.exe` entry point inside each portable `.zip` archive (for example, `hm.exe` built as a Node.js Single Executable Application or a thin Windows native launcher) attached to a published GitHub Release:

- `harness-mgr-vX.Y.Z-win-x64.zip` (containing `hm.exe`)
- `harness-mgr-vX.Y.Z-win-arm64.zip` (containing `hm.exe`)

> If you instead ship an MSI/Inno/WiX installer (`InstallerType: msi` or `inno`) or a Node-dependent launcher that requires `OpenJS.NodeJS.LTS >= 20.0.0`, update `InstallerType`, remove `NestedInstallerType`/`NestedInstallerFiles`, and add `Dependencies.PackageDependencies` as needed.

## Step 1: Update Version, URLs, and SHA-256

1. Cut and verify the GitHub Release (for example `v2.7.0`) with the Windows `.zip` assets attached.
2. Compute the uppercase 64-character hex SHA-256 digest of each `.zip` asset:

   ```powershell
   (Get-FileHash -Algorithm SHA256 .\harness-mgr-v2.7.0-win-x64.zip).Hash
   (Get-FileHash -Algorithm SHA256 .\harness-mgr-v2.7.0-win-arm64.zip).Hash
   ```

3. Update all three YAML files in `packaging/winget/manifests/`:
   - `PackageVersion` in all three files (e.g. `2.7.0`)
   - `ReleaseNotesUrl` in `OoklaArielRide.HarnessManager.locale.en-US.yaml`
   - `ReleaseDate`, `InstallerUrl`, and `InstallerSha256` (replacing every `<SHA256_PLACEHOLDER>`) in `OoklaArielRide.HarnessManager.installer.yaml`

## Step 2: Validate Locally with `winget`

On Windows 10/11 with App Installer (`winget`) installed:

```powershell
# Validate manifest schema and structure (manifest-only directory)
winget validate --manifest .\packaging\winget\manifests
```

Optional local end-to-end install test:

```powershell
winget settings --enable LocalManifestFiles
winget install --manifest .\packaging\winget\manifests
hm --version
winget uninstall --id OoklaArielRide.HarnessManager
```

## Step 3: Submit a PR to `microsoft/winget-pkgs`

### Option A: Manual pull request

1. Fork and clone [`microsoft/winget-pkgs`](https://github.com/microsoft/winget-pkgs).
2. Create the versioned manifest directory matching the package identifier:

   ```text
   manifests/o/OoklaArielRide/HarnessManager/<version>/
   ```

   For example, for version `2.7.0`:

   ```text
   manifests/o/OoklaArielRide/HarnessManager/2.7.0/OoklaArielRide.HarnessManager.yaml
   manifests/o/OoklaArielRide/HarnessManager/2.7.0/OoklaArielRide.HarnessManager.locale.en-US.yaml
   manifests/o/OoklaArielRide/HarnessManager/2.7.0/OoklaArielRide.HarnessManager.installer.yaml
   ```

3. Copy the updated manifests into that folder, run `winget validate --manifest <path>`, commit on a new branch, and open a PR against `microsoft/winget-pkgs`.

### Option B: Using `wingetcreate`

```powershell
winget install --id Microsoft.WingetCreate
wingetcreate submit .\packaging\winget\manifests
```

Wait for the `winget-pkgs` automated validation pipeline (schema check, URL/hash verification, and sandbox install/uninstall check) to pass before review and merge.
