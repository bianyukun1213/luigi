# Tests

`npm test` runs `tests/**/*.test.ts`. Test files mirror the production directories under `src/`; for example `src/core/pipeline.ts` is covered by `tests/core/pipeline.test.ts`.

Shared test code lives under `tests/support/`:

- `fixtures/` — fixed data, data builders and preset responses
- `doubles/` — fake implementations and recorders
- `assertions/` — reusable contract checks and DOM query helpers
- `generators/` — scripts that render, write or check fixture artifacts
- `harness/` — listeners, running-service startup and other environment wiring

Tests for test support sit beside the support code they cover. Production code lives under `src/` and never imports from `tests/`.

`npm run fixtures:check` validates the checked-in Telegram history bundle artifacts; `npm run fixtures:build` regenerates them.
