# TUI style guide
[README](../README.md) › TUI style guide

Use these rules for new screens and changes to existing widgets. See the [TUI guide](./tui-guide.md) for current shortcuts.

## 1. Design Principles

Give primary content more space than chrome. Show each fact in one place. Give every mouse action a keyboard equivalent.
Keep `renderFrame()` pure. Read a state snapshot and return the frame. Run filesystem, network and subprocess work outside the renderer.

## 2. Layout & Responsive Breakpoints

Use [`TUI_BREAKPOINTS`](../src/tui/primitives.js) for column thresholds. Measure terminal cells with `visibleLength()`.

| Columns | Layout for new surfaces |
| --- | --- |
| Below 60 or fewer than 18 rows | Show the resize message and keep quit available. |
| 60 to 79 | Keep the list visible. Open details in a popup. |
| 80 to 103 | Add secondary columns if they fit. Stack details when height permits. |
| 104 to 127 | Place the inspector beside the list if both fit. |
| 128+ | Add a category rail only if all three panes fit. |

Reserve at least 18 cells for Name, 28 for the Doctor title, 10 for Status and 36 for the Inspector.
Drop a pane before shrinking a primary field below its minimum. Discover and Ecosystem use the 128-column threshold for three panes.

## 3. Semantic Color Tokens

Use `theme.*` slots only. Use `text` for content, `muted` for context, `accent` for focus and `border` for dividers.
Pair `ok`, `warn`, `err` and `info` with words. Never rely on color alone. Keep the same actions in dark, light and `NO_COLOR` modes.

Use `BOX` and `getUiGlyphs()` for lines and symbols. Only render primitives may contain raw ANSI colors or box-drawing literals.
Lint checks widget literals, including template strings.

## 4. Canonical Status & Label Vocabulary

Use `statusBadge(key, width)` for inventory cells and `statusBadge(key)` for details.
Add new states to [`STATUS_VOCAB`](../src/status-vocab.js) with a plain explanation and a compact label.

| Key | Full | Compact |
| --- | --- | --- |
| `up-to-date` | current | current |
| `outdated` | update | update |
| `outdated-manual` | manual update | by hand |
| `ahead` | ahead | ahead |
| `needs-repair` | repair | repair |
| `app-managed` | app-managed | via app |
| `installed` | installed | installed |
| `pinned` | pinned | pinned |
| `shim-only` | shim only | shim |
| `not-installed` | available | available |
| `detection-off` | desktop detection off | scan off |
| `unvetted` | unvetted | unvetted |
| `partial` | partial pack installed | partial |
| `workspace` | workspace-relative | workspace |
| `running` | running | running |
| `not-in-path` | off PATH | off PATH |
| `configured` | configured | set up |
| `unconfigured` | not configured | no config |
| `missing` | missing config | missing |
| `override` | override (modified) | override |
| `identical` | duplicate (identical) | duplicate |
| `unverified` | unverified (large file) | unchecked |
| `unknown` | unknown | unknown |

Reserve `via app` for app-managed items. A missing version feed alone does not prove app ownership. Use `Skill`, `Updates` and `Issues` on filters.
Keep familiar type labels such as `CLI`, `MCP` and `LSP`. Do not use `unk`, `inst`, `Skl`, `Upd` or `Iss` as labels.

## 5. Tables, Columns & Truncation

Drop Source before Latest. Drop Doctor Info and Size before the title. Give extra space to Name before Source.
Cut names at the end with `truncateVisible()`. Use `truncatePathMiddle()` to keep the path root and filename.
Never cut keys, counts or status labels. Show an unchanged version once. Use `formatInspectorVersion()` for version pairs.

## 6. Header & Status Chips

Keep Simple quiet. Show actionable alerts, the remote indicator and one healthy mark after a successful scan.
Full can show telemetry. Follow `TOP_CHIP_DROP_ORDER` when space runs out.
Drop theme, RAM, platform and WSL first. Drop installed count, healthy, Doctor and updates next.
Name each destination explicitly. For example, `4 to fix · 3 Doctor` distinguishes the count from the shortcut.

## 7. Footers & Keycaps

Show at most 5 main hints or 6 modal hints. Use `theme.keyCap()`, lowercase action labels and two spaces between hints.
Put `Esc` last. Use `buildModalFooter()` for every modal. Supply candidates from longest to shortest, with at least one usable hint.
Keep hint counts equal in color and ASCII at each viewport.

Use one command per shortcut across global keys and the active tab. Check each modal separately.
Register each global or tab shortcut and each alternate key in `src/keybindings.js`. Use its stable ID for saved overrides.
Keep the command the same across row kinds. Case matters. Use `npm run ux:check` to check for collisions.
On Doctor, `a` always means Ask Agent. `S` or `Ctrl+A` selects or clears all visible fixable findings.
On Ecosystem, `H` hides or shows unconfigured entries. Shell profiles use `h` for history, `d` for diff and `u` for restore.
Keep `r` for refresh. Put skill copy removal in the `Enter` menu with confirmation.

## 8. Modals & Overlays

Use `Action · target` for titles and `Action | target` in ASCII. Reserve the right edge for position or count.
Use widths up to 78 columns for prompts, 86 for pickers and 98 for detail views.
Clamp the box to the viewport. Leave a one-row margin above and below when space permits.
Limit the primary `Enter` menu to 4 rows, including More options. Assign only digits `1` through `9`.
On `Esc`, restore the previous focus, selection and scroll position.

## 9. Notices & Error Copy

Say what happened and give the next action. For example, "Scan failed. Press r to retry."
Show a message in one place. A footer notice suppresses its toast. Keep raw `UPPER_SNAKE:` codes in diagnostic records, outside primary copy.

## 10. Mouse, Hover & Input Safety

Use motion for hover only. Activate a target only on a click or its keyboard shortcut.
Rebuild hit regions after resize. Treat bracketed paste as text and never dispatch pasted shortcuts.
Restore every terminal mode on exit, errors and handled signals. Pair mouse and paste setup with teardown.
Redact secrets and local identity before capture.

## 11. Accessibility

Respect `NO_COLOR`. Use printable ASCII chrome with `--ascii`. Keep focus visible through a marker or text.
Use a static frame with `reducedMotion`. Keep plain output usable with `TERM=dumb`.

## 12. New-Surface PR Checklist

1. Register the surface, fixture, opener and renderer in [`UX_SURFACES`](../scripts/lib/ux-surfaces.mjs).
2. Test hit regions, keyboard actions and focus restoration after resize.
3. Run `npm run lint` and `npm run ux:check` for the 60x18, 110x32 and 140x40 captures in both modes.
4. Check 140x40 with `npm run ux:gallery -- --out ../hm-gallery --viewports 140x40 --no-png`. Review the [capture instructions](./ux-review.md).
5. Run `npm run ux:check -- --update-baseline` after improvements. Review the diff in `scripts/lib/ux-budget-baseline.json`. Never raise a ceiling. The check tracks maximum `geometry.truncations` counts per surface and viewport. It tracks ASCII end cuts and shortened paths separately in `asciiTruncations` and `asciiPathTruncations`.
