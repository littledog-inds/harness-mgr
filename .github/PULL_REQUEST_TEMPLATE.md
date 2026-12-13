## Summary

<!-- Describe what this pull request changes and why. -->

Closes #

**Type of change:** <!-- e.g. bug fix / feature / security / packaging / CI / docs -->

## Verification Checklist

- [ ] `npm run lint` passes with zero errors or Gitleaks findings
- [ ] `npm run typecheck`, `npm run api:check`, `npm run man:check`, `npm run trust:check`, and `npm run release:check` pass (with `docs/images/.screenshots-meta.json` and `docs/images/screenshot-*.png` refreshed via `node scripts/capture-screenshot.mjs` if TUI visuals changed)
- [ ] `npm run test:coverage` passes across all unit, integration, and smoke suites (local or CI run), including env-var, TUI keybinding, JSDoc/API link, screenshot, and narrative-doc freshness checks
- [ ] Zero runtime npm dependencies preserved in `package.json`
- [ ] Subprocesses avoid shell interpolation (`shell: false` with explicit argument arrays) and no secrets/credentials are exposed
- [ ] No local AI agentic coding configs or planning artifacts (`AGENTS.md`, `CLAUDE.md`, `docs/superpowers/`, etc.) are staged
- [ ] Added or updated tests and documentation (`docs/configuration.md`, `docs/tui-guide.md`, `docs/api.md`, etc.), or verified neither is needed for this change

## Screenshots / Terminal Output (if applicable)

<!-- Paste relevant CLI output or TUI screenshots here. -->
