import type { WAMessage } from 'baileys';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { getMessageUpdateStatus } from '../../src/utils/renderStatus';

const mappedStatuses = ['ERROR', 'PENDING', 'SERVER_ACK', 'DELIVERY_ACK', 'READ', 'PLAYED'] as const;

for (const [code, expected] of mappedStatuses.entries()) {
  test(`maps status ${code} to ${expected}`, () => {
    assert.equal(getMessageUpdateStatus({ status: code }), expected);
  });
}

test('returns no status for an empty update', () => {
  assert.equal(getMessageUpdateStatus({}), undefined);
});

test('returns no status for null or unmapped codes', () => {
  assert.equal(getMessageUpdateStatus({ status: null }), undefined);
  assert.equal(getMessageUpdateStatus({ status: 6 }), undefined);
});

test('returns no status for an edit', () => {
  const update: Partial<WAMessage> = { message: { conversation: 'Edited' } };
  assert.equal(getMessageUpdateStatus(update), undefined);
});

test('returns no status for a poll vote', () => {
  const update: Partial<WAMessage> = { pollUpdates: [{ vote: { selectedOptions: [] } }] };
  assert.equal(getMessageUpdateStatus(update), undefined);
});

test('returns no status for a deletion', () => {
  const update: Partial<WAMessage> = { message: null };
  assert.equal(getMessageUpdateStatus(update), undefined);
});
