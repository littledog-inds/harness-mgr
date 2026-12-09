## Summary

<!-- Describe what this pull request changes and why. -->

Closes #

**Type of change:** <!-- e.g. bug fix / feature / security / packaging / CI / docs -->

## Verification Checklist

- [ ] `npm run lint` passes with zero errors or Gitleaks findings
- [ ] `npm run test:coverage` passes across all unit, integration, and smoke suites (local or CI run)
- [ ] Zero runtime npm dependencies preserved in `package.json`
- [ ] Subprocesses avoid shell interpolation (`shell: false` with explicit argument arrays) and no secrets/credentials are exposed
- [ ] No local AI agentic coding configs or planning artifacts (`AGENTS.md`, `CLAUDE.md`, `docs/superpowers/`, etc.) are staged
- [ ] Added or updated tests and documentation, or verified neither is needed for this change

## Screenshots / Terminal Output (if applicable)

<!-- Paste relevant CLI output or TUI screenshots here. -->
