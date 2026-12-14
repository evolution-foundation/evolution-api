import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildCloudApiStatusUpdate,
  getCloudApiStatusAction,
} from '../../src/api/integrations/channel/meta/cloud-api-status';

const key = { remoteJid: 'recipient', fromMe: false };
const instanceId = 'instance';

test('a valid status keeps the existing update event fields', () => {
  const action = getCloudApiStatusAction({ id: 'known', status: 'delivered' });
  const update = buildCloudApiStatusUpdate(action, 'stored', key, instanceId);
  const expected = {
    messageId: 'stored',
    keyId: 'known',
    remoteJid: 'recipient',
    fromMe: false,
    participant: 'recipient',
    status: 'DELIVERED',
    instanceId,
  };

  assert.deepEqual(update, { data: expected, event: expected });
});

test('a null message with an omitted status keeps the deletion action', () => {
  const action = getCloudApiStatusAction({ id: 'known', message: null });

  assert.deepEqual(action, { type: 'delete', id: 'known' });
  assert.equal(buildCloudApiStatusUpdate(action, 'stored', key, instanceId), undefined);
});

test('items without an id or without a valid status or deletion signal are ignored', () => {
  const items = [
    { id: 'known' },
    { status: 'read' },
    { message: null },
    { id: 'known', message: null, status: null },
    { id: 'known', status: 42 },
    null,
  ];

  for (const item of items) {
    assert.equal(getCloudApiStatusAction(item), undefined);
  }
});

test('failed statuses copy the errors array into the event', () => {
  const errors = [{ code: 1, title: 'Delivery failed', error_data: { details: 'Example detail' } }];
  const action = getCloudApiStatusAction({ id: 'known', status: 'failed', errors });
  const update = buildCloudApiStatusUpdate(action, 'stored', key, instanceId);

  assert.ok(update);
  assert.deepEqual(update.event, { ...update.data, errors });
  assert.notEqual('errors' in update.event && update.event.errors, errors);
  assert.equal('errors' in update.data, false);
});

test('errors are absent when omitted or when the status is not failed', () => {
  const failed = buildCloudApiStatusUpdate(
    getCloudApiStatusAction({ id: 'known', status: 'failed' }),
    'stored',
    key,
    instanceId,
  );
  const read = buildCloudApiStatusUpdate(
    getCloudApiStatusAction({ id: 'known', status: 'read', errors: [] }),
    'stored',
    key,
    instanceId,
  );

  assert.ok(failed);
  assert.ok(read);
  assert.equal('errors' in failed.event, false);
  assert.equal('errors' in read.event, false);
});

test('a batch can produce updates on both sides of an unknown id and an invalid item', () => {
  const storedIds = new Map([
    ['first', 'stored-first'],
    ['last', 'stored-last'],
  ]);
  const items = [
    { id: 'first', status: 'delivered' },
    { id: 'unknown', status: 'failed' },
    { id: 'first' },
    { id: 'last', status: 'read' },
  ];
  const updates = items.map((item) =>
    buildCloudApiStatusUpdate(getCloudApiStatusAction(item), storedIds.get(item.id), key, instanceId),
  );

  assert.deepEqual(
    updates.map((update) => update?.event.keyId),
    ['first', undefined, undefined, 'last'],
  );
});
