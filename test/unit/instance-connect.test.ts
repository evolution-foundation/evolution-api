import { describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { InstanceController } from '@api/controllers/instance.controller';

const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), verbose: vi.fn() };
const number = ['5511', '999999999'].join('');

// An instance whose socket is showing QR codes, or a pairing code for `phoneNumber`.
function pairingInstance(phoneNumber?: string) {
  const instance = {
    connectionStatus: { state: 'connecting' },
    phoneNumber,
    pairingCode: null as string | null,
    requestPairingCode: vi.fn(async (requested: string) => {
      instance.phoneNumber = requested;
      instance.pairingCode = 'PAIR1234';
    }),
    get qrCode() {
      return { code: 'QR-1', base64: 'data:image/png;base64,', pairingCode: instance.pairingCode, count: 1 };
    },
  };
  return instance;
}

const connect = (instance: ReturnType<typeof pairingInstance>, requested?: string) => {
  const controller = Object.assign(Object.create(InstanceController.prototype), {
    logger,
    waMonitor: { waInstances: { inst: instance } },
  });
  return controller.connectToWhatsapp({ instanceName: 'inst', number: requested });
};

describe('InstanceController.connectToWhatsapp while QR codes are shown', () => {
  it('switches to a pairing code when a number comes, instead of answering pairingCode null', async () => {
    const instance = pairingInstance();

    const result = await connect(instance, number);

    expect(instance.requestPairingCode).toHaveBeenCalledWith(number);
    expect(result).toEqual(expect.objectContaining({ pairingCode: 'PAIR1234' }));
  });

  it('requests a new code when the number is a different one', async () => {
    const instance = pairingInstance(['5511', '888888888'].join(''));

    await connect(instance, number);

    expect(instance.requestPairingCode).toHaveBeenCalledWith(number);
  });

  it('answers with the code already issued when the same number polls again', async () => {
    const instance = pairingInstance(number);

    await connect(instance, `+${number}`);

    expect(instance.requestPairingCode).not.toHaveBeenCalled();
  });

  it('leaves the QR codes alone when no number comes', async () => {
    const instance = pairingInstance();

    const result = await connect(instance);

    expect(instance.requestPairingCode).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ code: 'QR-1', pairingCode: null }));
  });
});
