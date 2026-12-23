/**
 * Test files outside `tests/http/` that directly exercise the Admin HTTP API.
 *
 * The Admin JSON API behavior document may cite these as evidence.
 */
export const ADMIN_HTTP_API_TEST_FILES = [
  'tests/extensions/telegram-history-import-api.test.ts',
  'tests/service/interactions-admin-scope.test.ts',
  'tests/service/cli-mappings.test.ts',
] as const;
