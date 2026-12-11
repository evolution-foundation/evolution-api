import assert from 'node:assert/strict';
import { test } from 'node:test';

import { shouldPersistConnectionStatus } from '../../src/api/integrations/channel/whatsapp/helpers/connectionStatus.helper.ts';

test('persists a current connecting transition from open', () => {
  assert.equal(shouldPersistConnectionStatus('open', 'connecting', 2, 2), true);
});

test('persists a retryable close and the following connecting transition', () => {
  assert.equal(shouldPersistConnectionStatus('open', 'close', 2, 2), true);
  assert.equal(shouldPersistConnectionStatus('close', 'connecting', 3, 3), true);
});

test('persists a current open transition', () => {
  assert.equal(shouldPersistConnectionStatus('connecting', 'open', 2, 2), true);
});

test('skips repeated statuses', () => {
  for (const status of ['connecting', 'open', 'close'] as const) {
    assert.equal(shouldPersistConnectionStatus(status, status, 2, 2), false);
  }
});

test('skips older connecting and close events after open', () => {
  assert.equal(shouldPersistConnectionStatus('open', 'connecting', 1, 2), false);
  assert.equal(shouldPersistConnectionStatus('open', 'close', 1, 2), false);
});

test('skips an older event while the newer status is still pending', () => {
  assert.equal(shouldPersistConnectionStatus(undefined, 'connecting', 1, 2), false);
});
