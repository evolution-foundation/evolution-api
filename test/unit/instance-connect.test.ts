import { describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { InstanceController } from '@api/controllers/instance.controller';

const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), verbose: vi.fn() };
const number = ['5511', '999999999'].join('');

// An instance whose socket is showing QR codes. The pairing policy itself is the service's (contract tests).
function pairingInstance() {
  let issued: string | null = null;
  return {
    connectionStatus: { state: 'connecting' },
    requestPairingCode: vi.fn(async () => {
      issued = 'PAIR1234';
    }),
    get qrCode() {
      return { code: 'QR-1', base64: 'data:image/png;base64,', pairingCode: issued, count: 1 };
    },
  };
}

const connect = (instance: ReturnType<typeof pairingInstance>, requested?: string) => {
  const controller = Object.assign(Object.create(InstanceController.prototype), {
    logger,
    waMonitor: { waInstances: { inst: instance } },
  });
  return controller.connectToWhatsapp({ instanceName: 'inst', number: requested });
};

describe('InstanceController.connectToWhatsapp while QR codes are shown', () => {
  it('asks the instance for a pairing code when a number comes, and answers with the QR payload holding it', async () => {
    const instance = pairingInstance();

    const result = await connect(instance, number);

    expect(instance.requestPairingCode).toHaveBeenCalledWith(number);
    expect(result).toEqual({ code: 'QR-1', base64: 'data:image/png;base64,', pairingCode: 'PAIR1234', count: 1 });
  });

  it('leaves the QR codes alone when no number comes', async () => {
    const instance = pairingInstance();

    const result = await connect(instance);

    expect(instance.requestPairingCode).not.toHaveBeenCalled();
    expect(result).toEqual({ code: 'QR-1', base64: 'data:image/png;base64,', pairingCode: null, count: 1 });
  });
});
