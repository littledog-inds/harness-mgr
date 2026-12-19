# Visual UX review

[README](../README.md) › Visual UX review

Plain-text checks cannot see low contrast, a Nerd Font glyph that spills over a border, or a selection that disappears without color. This workflow captures the TUI as pixels so a reviewer with vision (a person or an agent) can look at it.

**Audience:** Contributors and reviewers who check TUI changes by eye.

## 1. Capture

```sh
npm run ux:gallery -- --out /tmp/hm-ux
```

The sweep starts one headless session per variant over fixed sample data, in a temporary home, and drives it with the same `resize` and `screen` requests that `hm remote resize` and `hm remote screenshot` use.

| Axis | Default |
|---|---|
| Themes | `copper-slate` (dark), `catppuccin-latte` (light); `--themes all` for every built-in |
| Icons | `nerd`, `unicode`, `ascii` |
| `NO_COLOR` | one variant per icon mode |
| Viewports | `60x18`, `110x32`, `140x40` |
| Screens | All 40 [registered screens and dialogs](../scripts/lib/ux-surfaces.mjs), including Installed, Discover, Doctor, and Ecosystem |

The process viewer and remote-info modals are not captured, because they show host processes and connection details.

PNG output needs a local Edge, Chrome, or Chromium (`HM_BROWSER_PATH` overrides discovery; `--no-png` skips PNGs). Nerd Font icons need an installed Nerd Font. Without one they render as empty boxes, and the run prints a warning.

The default sweep captures 1,080 frames across 40 screens, three viewport sizes, and nine theme and icon combinations. Narrow it with `--themes`, `--icons`, `--viewports`, or `--screens`.

Output:

- `index.html`: self-contained gallery (images inlined, no scripts)
- `manifest.json`: one record per frame with its files, SHA-256 hashes, and flags
- `frames/<id>.{png,svg,ansi,txt,geometry.json}`

Frame ids look like `catppuccin-latte.nerd.110x32.palette` or `no-color.ascii.60x18.doctor`.

## 2. Inspect the pixels

For each frame, open the PNG and read its `geometry.json` next to it. Look for:

1. Icons that overlap a border or the next column. `tightPuaGlyphs` in the geometry file lists Nerd Font glyphs with no blank cell after them.
2. Text that is hard to read or invisible, mostly dim text on the light theme.
3. A focused row or selected option that you cannot tell apart in the `no-color.*` frames.
4. Wrapped modal text, clipped footers, and badges that compete with each other, mostly at `60x18`.
5. `geometry.ok: false`: torn boxes or overflow. A modal drawn over a box can cause this, so check the PNG before you call it a bug.

The renderer fits every text run to its cell width, so a PNG cannot show how far a specific terminal font overflows. Treat a tight glyph as a place to check in a real terminal.

### Optional advisory visual outlier ranking (`--jev` / `ux-gallery-jev.mjs`)

For large sweeps, you can optionally rank frames by visual outlier score using TypeSafe's `jev-1.14.0` image endpoint (`POST https://api.typesafe.ai/v1/systemone` with `TypeSafe-Danger-Zone-Images: true`):

```sh
# Capture 1x PNGs (280–1568 px per side) and attach advisory Jev outlier scores
npm run ux:gallery -- --out /tmp/hm-ux --jev

# Or score an existing ux:gallery directory (oversized 2x PNGs are downscaled in memory to <=1568 px)
node scripts/ux-gallery-jev.mjs --gallery /tmp/hm-ux --out /tmp/hm-ux/jev-outliers.json

# Or score standalone PNG files
node scripts/ux-gallery-jev.mjs --png docs/images/screenshot-installed.png

# Or run the seeded BEFORE/AFTER evaluation corpus (clean + intentionally broken renders)
node scripts/ux-gallery-jev.mjs eval --out /tmp/hm-jev-eval
```

- **Deterministic first, strictly advisory:** geometry checks and `findTightPuaGlyphs` always run first. Jev evaluates three typed questions (`text_clipped_or_overlapping` Noul, `low_contrast_unreadable` Noul explicitly excluding intentionally dimmed modal backdrops, and `visual_quality` 0 to 3 Score). The scores help rank outliers and never block CI.
- **Image opt-in & limits:** set `TYPESAFE_API_KEY` and enable image API usage for your key/account at `https://console.typesafe.ai/usage`. Jev requires still PNG/JPEG images sized `280–1568 px` per side (`<=1568 px` max edge); `--jev` captures at 1x scale, and `ux-gallery-jev.mjs` downscales oversized 2x Retina PNGs automatically in memory.
- **Fail-open behavior:** missing `TYPESAFE_API_KEY`, disabled-image HTTP errors (with a hint pointing to `console.typesafe.ai/usage`), dimension/resize errors, timeouts (`15s`), non-200 responses, or malformed JSON all fail open with a warning and exit `0`.
- **Seeded evaluation (pre-nightly-QA gate):** On the 11-frame synthetic seeded corpus using ordinary UI copy with no defect-naming labels (5 clean/dimmed-modal controls + 6 broken renders spanning clipped labels, broken light-theme contrast, overlapping modals, and Nerd Font collisions; 156 ms avg latency), deterministic checks alone achieved `P=1.00, R=0.50` (catching clipped labels and tight PUA glyphs), while adding Jev advisory ranking raised combined recall to `P=1.00, R=0.83` (`2` Jev-only high-threshold catches on broken light-theme contrast, overlapping modal ranked #3 at `clip=0.68`, all `6` broken renders ranked above all `5` clean/dimmed-modal controls, and `0` dimmed-modal backdrop false positives). Advisory Jev checks remain opt-in and are not yet enabled in `nightly-qa.yml` pending a `>=30` blind-labeled corpus clearing the `>=90%` Wilson 95% precision lower bound.

## 3. File findings with captured evidence

Never type a mockup of the current screen by hand. Generate the evidence block and paste it into the issue:

```sh
node scripts/ux-gallery.mjs evidence --gallery /tmp/hm-ux --frame no-color.ascii.140x40.palette --rows 8-20
```

It prints Markdown with the captured screen text, the ANSI source, a geometry summary, and the PNG and SVG hashes. It refuses to run if a capture file changed after the sweep.

`gh` cannot upload images to an issue. To show them inline, publish the PNG and SVG files you cite (for example on an evidence branch) and add `--asset-base-url https://…/<folder>`. Otherwise, drag the files into the issue in the browser.

- Objective defect: `type: bug`.
- Ergonomic recommendation: `type: feature`, milestone `Backlog`. Show the captured "before" evidence and describe the change in words.

## Privacy

The sweep shows fixed sample data, not your machine. It does not scan installed tools, probe WSL, or use the network, and the session inherits no `PATH`, tokens, or config variables. As a backstop, it masks your user and host names, and a frame that still matches the secret scrubber keeps only scrubbed plain text.
