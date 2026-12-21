# WinGet packaging (`LittleDogInds.HarnessManager`)

> [!NOTE]
> The tracked manifests are templates: they carry the current version (`2.18.0`) and `<SHA256_PLACEHOLDER>` digests, because the real SHA-256 values exist only after a release is published. Starting with `v2.10.0`, each tagged release builds both Windows portable `.zip` assets, renders manifests with the published digests via `scripts/update-winget-manifests.mjs`, and checks them with `winget validate`. `v2.9.1` and earlier shipped no Windows `.zip` assets.

This directory contains WinGet 1.6 multi-file manifests and the thin native Windows launcher source for publishing Harness Manager (`hm`) to [`microsoft/winget-pkgs`](https://github.com/microsoft/winget-pkgs):

- `manifests/LittleDogInds.HarnessManager.yaml`: version manifest
- `manifests/LittleDogInds.HarnessManager.locale.en-US.yaml`: default locale metadata manifest
- `manifests/LittleDogInds.HarnessManager.installer.yaml`: installer manifest (`x64` Windows 10 `10.0.17763.0`, `arm64` Windows 11 22H2 `10.0.22621.0` for native ARM64 .NET Framework 4.8.1 runtime support)
  - For `v2.17.0` and earlier, WinGet requires `OpenJS.NodeJS.LTS >= 20.0.0`.
  - Starting with `v2.17.1` through the rest of v2, WinGet requires `OpenJS.NodeJS.LTS >= 22.0.0`.
  - Starting with `v3.0.0`, WinGet requires `OpenJS.NodeJS.LTS >= 26.0.0`.
  - Prereleases use the same minimum as their target release.
- `launcher/hm-launcher.cs`: zero-dependency native Windows PE launcher source compiled to `hm.exe` for `x64` (`0x8664`) and `arm64` (`0xaa64`), with Job Object child-lifetime binding (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`)

## Upgrade after a release

WinGet can cache an older catalog for up to an hour. Once the new version reaches the WinGet catalog, exit `hm` and run these commands in PowerShell.

```powershell
winget source update
winget upgrade --id LittleDogInds.HarnessManager --exact
```

The refresh cannot install a version while its manifest PR still awaits approval.

## Automated Release Pipeline

Tagged releases in [`.github/workflows/release.yml`](../../.github/workflows/release.yml) automate Windows portable zip builds and WinGet manifest publishing:

1. **Deterministic native `hm.exe` launchers:** On `windows-latest`, `build-windows-launchers` runs `scripts/build-windows-launcher.mjs` to compile deterministic `x64` (`hm-x64.exe`, PE `0x8664`) and `arm64` (`hm-arm64.exe`, PE `0xaa64`) launchers from `packaging/winget/launcher/hm-launcher.cs` and uploads them (30-day retention) with verified SHA-256 outputs.
2. **Deterministic portable zips:** `scripts/build-windows-zip.mjs` packages allowlisted runtime files (`package.json`, `bin/`, `src/`, `catalog/`, `man/`, `README.md`, `LICENSE`, `CHANGELOG.md`), per-arch `PORTABLE-META.json`, CWD-safe `hm.ps1`, and the architecture-verified native `hm.exe` into:
   - `harness-mgr-v<version>-win-x64.zip`
   - `harness-mgr-v<version>-win-arm64.zip`
   Starting with v2.15.0, WinGet uses byte-identical copies named `harness-mgr-v<version>-winget-x64.zip` and `harness-mgr-v<version>-winget-arm64.zip`. Earlier releases use the portable filenames in their manifests.
3. **Checksums and provenance.** The release workflow records all four ZIPs in `SHA256SUMS.txt`, attests them with `actions/attest-build-provenance`, and uploads them to the GitHub Release.
4. **Post-release verification:** On `windows-latest`, `winget-verify` downloads the published zip, verifies its SHA-256, smoke-tests `hm.exe --version` and `hm.ps1 --version`, renders synchronized manifests via `scripts/update-winget-manifests.mjs`, and runs `winget validate`. It also installs and uninstalls the package with WinGet.
5. **Automated `winget-pkgs` PR (`winget-publish`):** Only `release` and `winget-verify` gate submission. On stable releases, when repository secret `WINGET_GITHUB_TOKEN` (a fine-grained or classic PAT with `public_repo` scope for a fork of `microsoft/winget-pkgs`) is configured, the `winget-publish` job validates the rendered manifests and runs `wingetcreate submit`. When `WINGET_GITHUB_TOKEN` is not configured, the job skips cleanly with a notice.

## Manual Submission (from Published Release Assets)

Always compute `microsoft/winget-pkgs` manifest digests from the **published GitHub Release's `SHA256SUMS.txt`** (never from a local rebuild, so hashes match the exact uploaded release assets):

```powershell
# 1. Download SHA256SUMS.txt from the published GitHub Release (replace v2.18.0)
gh release download v2.18.0 --repo littledog-inds/harness-mgr --pattern SHA256SUMS.txt --output dist\SHA256SUMS.txt --clobber

# 2. Render zero-placeholder WinGet manifests from the published release checksums
node scripts/update-winget-manifests.mjs --version 2.18.0 --checksums dist\SHA256SUMS.txt --out-dir dist\winget-manifests

# 3. Validate with winget on Windows 10/11
winget validate --manifest dist\winget-manifests
```

Then submit to [`microsoft/winget-pkgs`](https://github.com/microsoft/winget-pkgs):

### Option A: `wingetcreate`

```powershell
winget install --id Microsoft.WingetCreate
wingetcreate submit dist\winget-manifests
```

### Option B: Manual pull request

1. Fork and clone [`microsoft/winget-pkgs`](https://github.com/microsoft/winget-pkgs).
2. Create the versioned manifest directory:

   ```text
   manifests/l/LittleDogInds/HarnessManager/<version>/
   ```

3. Copy the three files from `dist\winget-manifests\` into that folder, run `winget validate --manifest <path>`, commit on a new branch, and open a PR against `microsoft/winget-pkgs`.

## Local Verification Build (Development Only)

To verify launcher compilation, portable zip assembly, and manifest rendering locally before cutting a release:

```powershell
# 1. Compile deterministic x64 and arm64 native hm.exe launchers
node scripts/build-windows-launcher.mjs --out-dir dist/launchers

# 2. Build deterministic portable zips and write local verification checksums
node scripts/build-windows-zip.mjs `
  --include-winget `
  --out-dir dist `
  --launcher-exe-x64 dist/launchers/hm-x64.exe `
  --launcher-exe-arm64 dist/launchers/hm-arm64.exe `
  --write-checksums dist/SHA256SUMS.txt

# 3. Render and validate manifests locally in a temporary directory
node scripts/update-winget-manifests.mjs --checksums dist/SHA256SUMS.txt --out-dir dist/winget-manifests
winget validate --manifest dist/winget-manifests
```
