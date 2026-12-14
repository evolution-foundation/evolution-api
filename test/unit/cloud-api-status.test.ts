import { buildCloudApiStatusUpdate, getCloudApiStatusAction } from '@api/integrations/channel/meta/cloud-api-status';
import { describe, expect, it } from 'vitest';

const key = { remoteJid: 'recipient', fromMe: false };
const instanceId = 'instance';

describe('Cloud API webhook statuses', () => {
  it('keeps the existing update event fields for a valid status', () => {
    const update = buildCloudApiStatusUpdate(
      getCloudApiStatusAction({ id: 'known', status: 'delivered' }),
      'stored',
      key,
      instanceId,
    );
    const expected = {
      messageId: 'stored',
      keyId: 'known',
      remoteJid: 'recipient',
      fromMe: false,
      participant: 'recipient',
      status: 'DELIVERED',
      instanceId,
    };

    expect(update).toEqual({ data: expected, event: expected });
  });

  it('keeps a null message with no status as a deletion', () => {
    const action = getCloudApiStatusAction({ id: 'known', message: null });

    expect(action).toEqual({ type: 'delete', id: 'known' });
    expect(buildCloudApiStatusUpdate(action, 'stored', key, instanceId)).toBeUndefined();
  });

  it.each([
    { id: 'known' },
    { status: 'read' },
    { message: null },
    { id: 'known', message: null, status: null },
    { id: 'known', status: 42 },
    null,
  ])('ignores %j', (item) => {
    expect(getCloudApiStatusAction(item)).toBeUndefined();
  });

  it('copies the errors of a failed status into the event only', () => {
    const errors = [{ code: 1, title: 'Delivery failed', error_data: { details: 'Example detail' } }];
    const update = buildCloudApiStatusUpdate(
      getCloudApiStatusAction({ id: 'known', status: 'failed', errors }),
      'stored',
      key,
      instanceId,
    );

    expect(update.event).toEqual({ ...update.data, errors });
    expect((update.event as any).errors).not.toBe(errors);
    expect(update.data).not.toHaveProperty('errors');
  });

  it('leaves errors out when they are missing or the status is not failed', () => {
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

    expect(failed.event).not.toHaveProperty('errors');
    expect(read.event).not.toHaveProperty('errors');
  });
});
