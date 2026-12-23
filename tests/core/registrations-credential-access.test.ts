import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CREDENTIAL_REENTRY_REASON } from '../../src/core/credential-cipher.ts';
import type { FakeExtension } from '../support/doubles/fake-extension.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { testCredentialCipher, walkthrough } from '../support/harness/harness.ts';

const OTHER_KEY = 'ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100';

test('startup registration reconciliation marks an unreadable credential and skips the external call', async () => {
  let applied = 0;
  const base = fakeExtension({ id: 'fake' });
  const extension: FakeExtension = {
    ...base,
    desiredRegistrations: () => ['menu'],
    async applyRegistration() {
      applied += 1;
    },
  };
  const w = await walkthrough({ extension });
  const stored = await w.repo.getSiloAccount(w.account.id);
  assert.ok(stored !== undefined);
  await w.repo.updateSiloAccount({
    ...stored,
    credential: testCredentialCipher(OTHER_KEY).encrypt('stale-token'),
  });
  applied = 0;

  await w.pipeline.reconcileExtensionRegistrations();

  assert.equal(applied, 0, 'the extension never receives an unusable credential');
  const after = await w.repo.getSiloAccount(w.account.id);
  assert.equal(after?.credentialError, CREDENTIAL_REENTRY_REASON);
  assert.ok(
    w.logger.entries.some(
      (entry) =>
        entry.message === 'extension registrations skipped because the credential is not available',
    ),
  );
});
