import { describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { InstanceController } from '@api/controllers/instance.controller';

const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), verbose: vi.fn() };

const stateOf = (instance: Record<string, unknown>) => {
  const controller = Object.assign(Object.create(InstanceController.prototype), {
    logger,
    waMonitor: { waInstances: { inst: instance } },
  });
  return controller.connectionState({ instanceName: 'inst' });
};

describe('InstanceController.connectionState', () => {
  it('asks Meta about a Cloud API number before answering', async () => {
    const instance: any = { connectionStatus: { state: 'open' } };
    instance.checkNumberStatus = vi.fn(async () => {
      instance.connectionStatus = { state: 'close' };
    });

    expect(await stateOf(instance)).toEqual({ instance: { instanceName: 'inst', state: 'close' } });
    expect(instance.checkNumberStatus).toHaveBeenCalled();
  });

  it('answers with the known state when the check fails', async () => {
    const instance = {
      connectionStatus: { state: 'open' },
      checkNumberStatus: vi.fn(async () => {
        throw new Error('boom');
      }),
    };

    expect(await stateOf(instance)).toEqual({ instance: { instanceName: 'inst', state: 'open' } });
  });

  it('answers as before for an instance without that check', async () => {
    expect(await stateOf({ connectionStatus: { state: 'connecting' } })).toEqual({
      instance: { instanceName: 'inst', state: 'connecting' },
    });
  });
});
