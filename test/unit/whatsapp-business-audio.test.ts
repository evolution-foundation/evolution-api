// Importing the service needs a generated Prisma client (npm run db:generate).
import '@api/server.module';

import axios from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SendAudioDto, SendMediaDto } from '@api/dto/sendMessage.dto';
import { BusinessStartupService } from '@api/integrations/channel/meta/whatsapp.business.service';
import { OGG_OPUS, readOpusHead } from '@utils/detectAudioType';

import {
  decodedSeconds,
  m4a,
  mp3Id3,
  oggOpus,
  oggVorbis,
  SAMPLE_SECONDS,
  stereoOpusSample,
  vorbisSample,
} from './fixtures/audio';

type UploadedFile = { buffer: Buffer; originalname: string; mimetype: string };
type UploadedMedia = { fileName: string; mimetype?: string; media: string | UploadedFile };
type Upload = { media: UploadedMedia; isFile: boolean };
type SentPayload = { type: string; audio?: Record<string, unknown>; context?: { message_id: string } };
type ProcessedAudio = { mimetype: string; fileName?: string; voice?: boolean; ptt?: boolean; id?: string };

type TestService = {
  uploads: Upload[];
  sent: SentPayload[];
  processAudio(audio: string, number: string, file?: UploadedFile): Promise<ProcessedAudio>;
  audioWhatsapp(data: SendAudioDto): Promise<unknown>;
  mediaMessage(data: SendMediaDto): Promise<unknown>;
};

/**
 * A BusinessStartupService that records its uploads to the Graph API and stops right after building
 * the message payload, before the network and the database.
 */
function service(converterUrl?: string): TestService {
  const uploads: Upload[] = [];
  const sent: SentPayload[] = [];
  const doubles = {
    uploads,
    sent,
    logger: { verbose: vi.fn(), error: vi.fn(), log: vi.fn(), warn: vi.fn() },
    configService: { get: () => ({ API_URL: converterUrl }) },
    getIdMedia: vi.fn(async (media: UploadedMedia, isFile = false) => {
      uploads.push({ media, isFile });
      return 'media-id';
    }),
    post: vi.fn(async (payload: SentPayload) => {
      sent.push(payload);
      throw new Error('stop before network');
    }),
  };
  // The doubles replace the private collaborators of the real class, so the result is only typed by what tests use.
  return Object.assign(Object.create(BusinessStartupService.prototype) as object, doubles) as unknown as TestService;
}

/** The uploaded media as a buffer, whether it went up as base64 or as a multipart file. */
const uploadedBytes = (upload: Upload) =>
  typeof upload.media.media === 'string' ? Buffer.from(upload.media.media, 'base64') : upload.media.media.buffer;

const NUMBER = '5511900000000';
const file = (buffer: Buffer, originalname: string, mimetype: string): UploadedFile => ({
  buffer,
  originalname,
  mimetype,
});

afterEach(() => vi.restoreAllMocks());

describe('BusinessStartupService voice notes', () => {
  it('uploads mono Ogg/Opus as is, labelled with its codec instead of audio/mpeg', async () => {
    const instance = service();
    const result = await instance.processAudio(oggOpus.toString('base64'), '+55 11 90000-0000');

    expect(instance.uploads).toHaveLength(1);
    expect(instance.uploads[0].media).toMatchObject({ mimetype: OGG_OPUS.mimetype, media: oggOpus.toString('base64') });
    expect(instance.uploads[0].media.fileName).toMatch(/\.ogg$/);
    expect(result).toMatchObject({ mimetype: OGG_OPUS.mimetype, voice: true, ptt: true, id: 'media-id' });
  });

  it('sends Ogg/Opus from sendWhatsAppAudio with voice: true and keeps quoted replies', async () => {
    const instance = service();
    const data = { number: NUMBER, audio: oggOpus.toString('base64'), quoted: { key: { id: 'quoted-id' } } };
    await expect(instance.audioWhatsapp(data as SendAudioDto)).rejects.toThrow();

    expect(instance.sent[0].type).toBe('audio');
    expect(instance.sent[0].audio).toEqual({ id: 'media-id', voice: true });
    expect(instance.sent[0].context).toEqual({ message_id: 'quoted-id' });
  });

  it('keeps mono Ogg/Opus away from an MP3 converter, which would drop the voice note format', async () => {
    const post = vi.spyOn(axios, 'post');
    const instance = service('https://converter.invalid');
    const result = await instance.processAudio(oggOpus.toString('base64'), NUMBER);

    expect(post).not.toHaveBeenCalled();
    expect(result).toMatchObject({ mimetype: OGG_OPUS.mimetype, voice: true });
  });

  it('labels multipart Ogg/Opus from its content, not from the name and type the client sent', async () => {
    const instance = service('https://converter.invalid');
    const result = await instance.processAudio('', NUMBER, file(oggOpus, 'recording.bin', 'application/octet-stream'));

    expect(result.voice).toBe(true);
    expect(instance.uploads[0].isFile).toBe(true);
    expect(instance.uploads[0].media.media).toMatchObject({ mimetype: OGG_OPUS.mimetype });
    expect((instance.uploads[0].media.media as UploadedFile).originalname).toMatch(/\.ogg$/);
  });

  it('downmixes stereo Opus to mono, which the Cloud API requires, even with an MP3 converter', async () => {
    const post = vi.spyOn(axios, 'post');
    const instance = service('https://converter.invalid');
    const result = await instance.processAudio(stereoOpusSample.toString('base64'), NUMBER);

    expect(post).not.toHaveBeenCalled();
    const uploaded = uploadedBytes(instance.uploads[0]);
    expect(readOpusHead(uploaded)).toEqual({ channels: 1, mappingFamily: 0 });
    expect(decodedSeconds(uploaded)).toBeCloseTo(SAMPLE_SECONDS, 1);
    expect(result).toMatchObject({ mimetype: OGG_OPUS.mimetype, voice: true, ptt: true });
  });

  it('downmixes multipart stereo Opus too', async () => {
    const instance = service();
    const result = await instance.processAudio('', NUMBER, file(stereoOpusSample, 'recording.ogg', 'audio/ogg'));

    expect(readOpusHead(uploadedBytes(instance.uploads[0]))?.channels).toBe(1);
    expect(result.voice).toBe(true);
  });

  it('transcodes Ogg with another codec to mono Ogg/Opus without a converter, keeping the audio', async () => {
    const instance = service();
    const result = await instance.processAudio(vorbisSample.toString('base64'), NUMBER);

    const uploaded = uploadedBytes(instance.uploads[0]);
    expect(readOpusHead(uploaded)).toEqual({ channels: 1, mappingFamily: 0 });
    expect(decodedSeconds(uploaded)).toBeCloseTo(SAMPLE_SECONDS, 1);
    expect(instance.uploads[0].media.fileName).toMatch(/\.ogg$/);
    expect(result).toMatchObject({ mimetype: OGG_OPUS.mimetype, voice: true, ptt: true });
  });

  it('leaves Ogg with another codec to the converter when one is configured', async () => {
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { audio: mp3Id3.toString('base64') } });
    const instance = service('https://converter.invalid');
    const result = await instance.processAudio(vorbisSample.toString('base64'), NUMBER);

    expect(post).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ mimetype: 'audio/mpeg', id: 'media-id' });
    expect(result.voice).toBeUndefined();
  });

  it('answers 400 for Ogg it cannot read, before uploading', async () => {
    for (const data of [oggVorbis, oggOpus.subarray(0, 30), Buffer.from('OggS')]) {
      const instance = service();
      await expect(instance.processAudio(data.toString('base64'), NUMBER)).rejects.toMatchObject({ status: 400 });
      expect(instance.uploads).toHaveLength(0);
    }
  });
});

describe('BusinessStartupService ordinary audio', () => {
  it('keeps MP3 uploads as audio/mpeg', async () => {
    const instance = service();
    const result = await instance.processAudio(mp3Id3.toString('base64'), NUMBER);

    expect(instance.uploads[0].media).toMatchObject({ mimetype: 'audio/mpeg' });
    expect(instance.uploads[0].media.fileName).toMatch(/\.mp3$/);
    expect(result.mimetype).toBe('audio/mpeg');
  });

  it('labels other multipart audio from its content when there is no converter', async () => {
    const instance = service();
    const result = await instance.processAudio('', NUMBER, file(m4a, 'recording.bin', 'application/octet-stream'));

    expect(result.mimetype).toBe('audio/mp4');
    expect(instance.uploads[0].media.media).toMatchObject({ mimetype: 'audio/mp4' });
    expect((instance.uploads[0].media.media as UploadedFile).originalname).toMatch(/\.m4a$/);
  });

  it('keeps the client type of multipart audio it does not recognise', async () => {
    const instance = service();
    const wav = file(Buffer.from('RIFF....WAVEfmt '), 'recording.wav', 'audio/wav');
    const result = await instance.processAudio('', NUMBER, wav);

    expect(result.mimetype).toBe('audio/wav');
    expect((instance.uploads[0].media.media as UploadedFile).originalname).toBe('recording.wav');
  });

  it('keeps MP3 from sendWhatsAppAudio an ordinary audio message', async () => {
    const instance = service();
    const data = { number: NUMBER, audio: mp3Id3.toString('base64') };
    await expect(instance.audioWhatsapp(data as SendAudioDto)).rejects.toThrow();

    expect(instance.sent[0].audio).toEqual({ id: 'media-id' });
  });

  it('keeps Ogg/Opus from sendMedia an ordinary audio message', async () => {
    const instance = service();
    const data = { number: NUMBER, media: oggOpus.toString('base64'), mediatype: 'audio', fileName: 'recording.ogg' };
    await expect(instance.mediaMessage(data as SendMediaDto)).rejects.toThrow();

    expect(instance.sent[0].audio).toEqual({ id: 'media-id' });
  });
});
