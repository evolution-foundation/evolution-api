import { describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { InstanceController } from '@api/controllers/instance.controller';

const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), verbose: vi.fn() };

const restart = (instance: Record<string, unknown>) => {
  const controller = Object.assign(Object.create(InstanceController.prototype), {
    logger,
    configService: { get: () => ({ ENABLED: false }) },
    waMonitor: { waInstances: { inst: instance } },
  });
  return controller.restartInstance({ instanceName: 'inst' });
};

describe('InstanceController.restartInstance', () => {
  it('stops a QR or pairing-code generation in progress instead of starting another one', async () => {
    const instance = {
      connectionStatus: { state: 'connecting' },
      isPairing: () => true,
      stopPairing: vi.fn(async () => undefined),
      restart: vi.fn(async () => undefined),
    };

    const result = await restart(instance);

    expect(instance.stopPairing).toHaveBeenCalled();
    expect(instance.restart).not.toHaveBeenCalled();
    expect(result).toEqual({ instance: { instanceName: 'inst', status: 'close' } });
  });

  it('still restarts a paired instance', async () => {
    const instance = {
      connectionStatus: { state: 'open' },
      isPairing: () => false,
      stopPairing: vi.fn(async () => undefined),
      restart: vi.fn(async () => undefined),
    };

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const restarting = restart(instance);
      await vi.runAllTimersAsync();
      await restarting;
    } finally {
      vi.useRealTimers();
    }

    expect(instance.restart).toHaveBeenCalled();
    expect(instance.stopPairing).not.toHaveBeenCalled();
  });
});
