# luigi

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues (`bianyukun1213/luigi`) and are managed with `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles use their default label strings. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` plus `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Repository layout

**README FILES ARE CONCISE ENTRY POINTS**: A README tells a newcomer what the project does, how to get started, and where to read next. Focus on what a newcomer needs to know; keep low-level implementation details in code, contracts, or ADRs, and feature usage guides in their own docs. Link the docs from the README.

**DEPLOYMENT DOCS SERVE DEPLOYERS**: `docs/deployment.md` tells an operator how to install, configure, deploy, and run the service. Focus on what a deployer needs to know; keep low-level implementation details in code, contracts, or ADRs, and feature usage guides in their own docs.

- Contracts start at `contracts/README.md`; tests live under `tests/` and mirror `src/`. Shared test code lives under `tests/support/`.
- Application-specific production code and names belong under `src/extensions/`; `tests/extension/boundary.test.ts` scans production `src/` only. `tests/structure.test.ts` keeps tests and support code under `tests/` and prevents production code from importing them.
- Extension work: `src/extension/interface.ts` is authoritative; `docs/extension-author-guide.md` is the worked guide.
- Run `npm test` before finishing; `npm run test:quiet` gives a compact run and keeps the full log in `.scratch/test-output.log`. Targeted test runs skip cross-tree checks such as the boundary and contract link checks.
- Test conventions: before changing tests or test fixtures, read `docs/agents/testing.md` (Fetch-safe listeners, scratch cleanup, `t.after` order, flake acceptance).
