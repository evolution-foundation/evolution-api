import { beforeEach, describe, expect, it, vi } from 'vitest';

const s3 = vi.hoisted(() => ({
  uploadFile: vi.fn(async () => undefined),
  getObjectUrl: vi.fn(async () => 'https://s3.example/bucket/object'),
}));

vi.mock('@api/integrations/storage/s3/libs/minio.server', () => s3);
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';

const remoteJid = ['5511', '900000001'].join('') + '@s.whatsapp.net';

const audio = {
  key: { id: 'AUDIO-1', remoteJid, fromMe: false },
  message: { audioMessage: { url: 'https://mmg.whatsapp.net/a', mediaKey: 'key', mimetype: 'audio/ogg' } },
};

const video = {
  key: { id: 'VIDEO-1', remoteJid, fromMe: false },
  message: { videoMessage: { url: 'https://mmg.whatsapp.net/v', mediaKey: 'key', mimetype: 'video/mp4' } },
};

const downloaded = { buffer: Buffer.from('ogg'), mediaType: 'audio', fileName: 'AUDIO-1.ogg', size: { fileLength: { low: 3 } } };

function fakeService(s3Config = { ENABLE: true, SAVE_VIDEO: true }) {
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    instance: { id: 'instance-id', name: 'baileys-test' },
    instanceId: 'instance-id',
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    configService: { get: vi.fn((key: string) => (key === 'S3' ? s3Config : {})) },
    getBase64FromMediaMessage: vi.fn(async () => downloaded),
    prismaRepository: {
      media: { create: vi.fn(async () => ({})) },
      message: { update: vi.fn(async () => ({})) },
    },
  });
  return service;
}

const raw = (message: any) => ({ key: message.key, message: { ...message.message }, messageType: 'audioMessage' });

beforeEach(() => {
  s3.uploadFile.mockClear();
  s3.getObjectUrl.mockClear();
});

describe('BaileysStartupService.uploadReceivedMediaToS3', () => {
  it('sends the mediaUrl in the webhook payload when the message is not stored', async () => {
    const service = fakeService();
    const messageRaw = raw(audio);

    await service.uploadReceivedMediaToS3(audio, messageRaw);

    expect(s3.uploadFile).toHaveBeenCalledOnce();
    expect(messageRaw.message.mediaUrl).toBe('https://s3.example/bucket/object');
    expect(service.prismaRepository.media.create).not.toHaveBeenCalled();
    expect(service.prismaRepository.message.update).not.toHaveBeenCalled();
  });

  it('links the media to the stored message and saves the mediaUrl on it', async () => {
    const service = fakeService();
    const messageRaw = raw(audio);

    await service.uploadReceivedMediaToS3(audio, messageRaw, 'message-id');

    expect(service.prismaRepository.media.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ messageId: 'message-id', instanceId: 'instance-id', type: 'audio' }),
    });
    expect(service.prismaRepository.message.update).toHaveBeenCalledWith({
      where: { id: 'message-id' },
      data: expect.objectContaining({ message: expect.objectContaining({ mediaUrl: 'https://s3.example/bucket/object' }) }),
    });
  });

  it('skips a video when S3_SAVE_VIDEO is off and lets the caller go on', async () => {
    const service = fakeService({ ENABLE: true, SAVE_VIDEO: false });
    const messageRaw = raw(video);

    await expect(service.uploadReceivedMediaToS3(video, messageRaw)).resolves.toBeUndefined();

    expect(service.getBase64FromMediaMessage).not.toHaveBeenCalled();
    expect(s3.uploadFile).not.toHaveBeenCalled();
    expect(messageRaw.message).not.toHaveProperty('mediaUrl');
  });

  it('skips the upload when the media cannot be downloaded', async () => {
    const service = fakeService();
    service.getBase64FromMediaMessage.mockResolvedValueOnce(null);

    await expect(service.uploadReceivedMediaToS3(audio, raw(audio))).resolves.toBeUndefined();

    expect(s3.uploadFile).not.toHaveBeenCalled();
  });

  it('logs a failed upload instead of throwing it at the caller', async () => {
    const service = fakeService();
    s3.uploadFile.mockRejectedValueOnce(new Error('bucket down'));

    await expect(service.uploadReceivedMediaToS3(audio, raw(audio), 'message-id')).resolves.toBeUndefined();

    expect(service.logger.error).toHaveBeenCalled();
    expect(service.prismaRepository.media.create).not.toHaveBeenCalled();
  });
});
