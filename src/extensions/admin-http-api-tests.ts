/**
 * Test files outside `src/http/` that directly exercise the Admin HTTP API.
 *
 * The Admin JSON API behavior document may cite these as evidence. Keeping the
 * application-specific paths in the extensions area keeps the source-tree
 * boundary check intact.
 */
export const ADMIN_HTTP_API_TEST_FILES = [
  'src/extensions/telegram-history-import-api.test.ts',
  'src/service/interactions-admin-scope.test.ts',
  'src/service/cli-mappings.test.ts',
] as const;
