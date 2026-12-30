import { EventEmitter2 } from 'eventemitter2';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { InstanceController } from '@api/controllers/instance.controller';
import { WAMonitoringService } from '@api/services/monitor.service';
import { ConfigService } from '@config/env.config';

const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), verbose: vi.fn() };

describe('InstanceController.deleteInstance', () => {
  it('still removes the instance when clearing the Chatwoot cache fails', async () => {
    const eventEmitter = { emit: vi.fn() };
    const controller = Object.assign(Object.create(InstanceController.prototype), {
      logger,
      eventEmitter,
      configService: { get: () => ({ ENABLED: true }) },
      connectionState: vi.fn(async () => ({ instance: { state: 'close' } })),
      waMonitor: {
        waInstances: {
          gone: {
            instanceId: 'instance-id',
            clearCacheChatwoot: () => {
              throw new Error('chatwoot cache unavailable');
            },
            sendDataWebhook: vi.fn(),
          },
        },
      },
    });

    const result = await controller.deleteInstance({ instanceName: 'gone' });

    expect(result).toEqual(expect.objectContaining({ status: 'SUCCESS' }));
    expect(eventEmitter.emit).toHaveBeenCalledWith('remove.instance', 'gone', 'inner');
  });
});

describe('WAMonitoringService remove.instance', () => {
  it('drops the instance from memory even when its REMOVE_INSTANCE webhook fails', async () => {
    const eventEmitter = new EventEmitter2();
    const monitor = new WAMonitoringService(
      eventEmitter,
      new ConfigService(),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    vi.spyOn(monitor, 'cleaningUp').mockResolvedValue(undefined);
    vi.spyOn(monitor, 'cleaningStoreData').mockResolvedValue(undefined);
    monitor.waInstances.gone = {
      sendDataWebhook: vi.fn(async () => {
        throw new Error('webhook down');
      }),
    };

    await eventEmitter.emitAsync('remove.instance', 'gone').catch(() => undefined);

    expect(monitor.waInstances.gone).toBeUndefined();
  });
});

describe('WAMonitoringService.cleaningUp', () => {
  // Called for every removed instance and on logout.instance: by then the stored credentials are gone.
  const monitorWith = (redis: { ENABLED: boolean; SAVE_INSTANCES: boolean }, saveInstancesInDatabase = true) => {
    const config: Record<string, unknown> = {
      DATABASE: { SAVE_DATA: { INSTANCE: saveInstancesInDatabase } },
      CACHE: { REDIS: redis },
      PROVIDER: { ENABLED: false },
    };
    const prisma: any = {
      instance: {
        findFirst: vi.fn(async () => ({ id: 'instance-id', name: 'gone' })),
        update: vi.fn(async () => ({ id: 'instance-id', name: 'gone' })),
      },
      session: { deleteMany: vi.fn(async () => ({ count: 1 })) },
    };
    const cache = { delete: vi.fn(async () => 1) };
    const monitor = new WAMonitoringService(
      new EventEmitter2(),
      { get: (key: string) => config[key] } as any,
      prisma,
      {} as any,
      cache as any,
      {} as any,
      {} as any,
    );

    return { monitor, cache };
  };

  it('deletes the Redis hash of the Baileys auth state when Redis is enabled without CACHE_REDIS_SAVE_INSTANCES', async () => {
    const { monitor, cache } = monitorWith({ ENABLED: true, SAVE_INSTANCES: false });

    await monitor.cleaningUp('gone');

    expect(cache.delete).toHaveBeenCalledWith('instance-id');
  });

  it('still deletes the saved instance and its auth state with CACHE_REDIS_SAVE_INSTANCES', async () => {
    const { monitor, cache } = monitorWith({ ENABLED: true, SAVE_INSTANCES: true });

    await monitor.cleaningUp('gone');

    expect(cache.delete).toHaveBeenCalledWith('gone');
    expect(cache.delete).toHaveBeenCalledWith('instance-id');
  });

  it('deletes the auth state of the running instance by its id when instances are not saved in the database', async () => {
    const { monitor, cache } = monitorWith({ ENABLED: true, SAVE_INSTANCES: true }, false);
    monitor.waInstances.gone = { instanceId: 'running-instance-id' };

    await monitor.cleaningUp('gone');

    expect(cache.delete).toHaveBeenCalledWith('gone');
    expect(cache.delete).toHaveBeenCalledWith('running-instance-id');
  });

  it('does not touch Redis when it is disabled', async () => {
    const { monitor, cache } = monitorWith({ ENABLED: false, SAVE_INSTANCES: false });

    await monitor.cleaningUp('gone');

    expect(cache.delete).not.toHaveBeenCalled();
  });
});
