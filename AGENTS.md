# luigi

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues (`bianyukun1213/luigi`) and are managed with `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles use their default label strings. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` plus `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Admin JSON API contract

An Admin JSON API change runs `npm run openapi` and then `npm test`. Never hand-edit `contracts/admin-json-api/generated/openapi.json`, `contracts/admin-json-api/generated/reference.md` or any other generated file: edit the TypeBox route schemas or the generator and regenerate. Non-schema behavior rules live in `contracts/admin-json-api/behavior.md`. See `docs/adr/0041-admin-json-api-contract-from-route-schemas.md`.
