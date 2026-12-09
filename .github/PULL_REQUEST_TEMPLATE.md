## Summary

<!-- Describe what this pull request changes and why. -->

Closes #

**Type of change:** <!-- bug fix | feature | security/hardening | packaging, CI or docs -->

## Verification Checklist

- [ ] `npm run lint` passes with zero errors or Gitleaks findings
- [ ] `npm run test:coverage` passes across all unit, integration, and smoke suites
- [ ] Zero runtime npm dependencies preserved in `package.json`
- [ ] Subprocesses avoid shell interpolation (`shell: false` with explicit argument arrays) and no secrets/credentials are exposed
- [ ] No local AI agentic coding configs or planning artifacts (`AGENTS.md`, `CLAUDE.md`, `docs/superpowers/`, etc.) are staged
- [ ] Tests and documentation are updated wherever the change needs them (note anything deliberately left out in the summary)

## Screenshots / Terminal Output (if applicable)

<!-- Paste relevant CLI output or TUI screenshots here. -->
