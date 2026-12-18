import { EventEmitter2 } from 'eventemitter2';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { WAMonitoringService } from '@api/services/monitor.service';
import { ConfigService } from '@config/env.config';

// A monitor whose WA_BUSINESS settings ask for a check of the Cloud API numbers every `minutes`.
function monitorWith(minutes: number) {
  const real = new ConfigService();
  const configService = {
    get: (key: string) =>
      key === 'WA_BUSINESS' ? { ...real.get<any>(key), NUMBER_CHECK_MINUTES: minutes } : real.get<any>(key),
  };
  const none = {} as any;
  return new WAMonitoringService(new EventEmitter2(), configService as any, none, none, none, none, none) as any;
}

describe('WAMonitoringService, the periodic check of the Cloud API numbers', () => {
  afterEach(() => vi.useRealTimers());

  it('checks each instance with a Meta number, one at a time, and goes on after a failed check', async () => {
    const monitor = monitorWith(0);
    const order: string[] = [];
    const check = (name: string, fails = false) =>
      vi.fn(async () => {
        order.push(`start ${name}`);
        await new Promise((resolve) => setImmediate(resolve));
        order.push(`end ${name}`);
        if (fails) throw new Error('Graph is down');
      });
    monitor.waInstances.first = { checkNumberStatus: check('first', true) };
    monitor.waInstances.qr = { connectionStatus: { state: 'open' } }; // Baileys: nothing to ask Meta
    monitor.waInstances.second = { checkNumberStatus: check('second') };

    await monitor.checkCloudApiNumbers();

    expect(order).toEqual(['start first', 'end first', 'start second', 'end second']);
  });

  it('does not start a round while the previous one is still running', async () => {
    const monitor = monitorWith(0);
    let finish: () => void = () => undefined;
    const slow = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    monitor.waInstances.cloud = { checkNumberStatus: slow };

    const round = monitor.checkCloudApiNumbers();
    await monitor.checkCloudApiNumbers();
    finish();
    await round;

    expect(slow).toHaveBeenCalledTimes(1);
  });

  it('runs every WA_BUSINESS_NUMBER_CHECK_MINUTES', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] });
    const monitor = monitorWith(30);
    const rounds = vi.spyOn(monitor, 'checkCloudApiNumbers').mockResolvedValue(undefined);

    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(rounds).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(rounds).toHaveBeenCalledTimes(1);
  });

  it('waits the longest a timer allows for an interval beyond it, instead of running every millisecond', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] });
    const monitor = monitorWith(60 * 24 * 365);
    const rounds = vi.spyOn(monitor, 'checkCloudApiNumbers').mockResolvedValue(undefined);

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(rounds).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_147_483_647);
    expect(rounds).toHaveBeenCalledTimes(1);
  });

  it('does not run when WA_BUSINESS_NUMBER_CHECK_MINUTES is 0', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] });
    const monitor = monitorWith(0);
    const rounds = vi.spyOn(monitor, 'checkCloudApiNumbers').mockResolvedValue(undefined);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);

    expect(rounds).not.toHaveBeenCalled();
  });
});
