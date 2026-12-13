// Run: npx tsx --test test/whatsapp-business-audio.test.ts
// Importing the service needs a generated Prisma client (npm run db:generate).
import '../src/api/server.module';

import { BusinessStartupService } from '../src/api/integrations/channel/meta/whatsapp.business.service';
import { detectAudioType } from '../src/utils/detectAudioType';
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

after(() => setImmediate(() => process.exit(0)));

// Synthetic headers only: enough bytes for the magic numbers, no real audio.
// First Ogg page: 27-byte header ending in the segment count, a one-entry segment table, then the codec header.
const oggPage = (packet: Buffer) =>
  Buffer.concat([
    Buffer.from('OggS', 'latin1'),
    Buffer.from([0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, packet.length]),
    packet,
    Buffer.alloc(32),
  ]);
const oggOpus = oggPage(Buffer.concat([Buffer.from('OpusHead', 'latin1'), Buffer.alloc(11)]));
const oggVorbis = oggPage(Buffer.concat([Buffer.from([1]), Buffer.from('vorbis', 'latin1'), Buffer.alloc(23)]));
const mp3Id3 = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.alloc(32)]);
const mp3Frame = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(32)]);
const aacAdts = Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80]), Buffer.alloc(32)]);
const m4a = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A ', 'latin1'), Buffer.alloc(32)]);
const amr = Buffer.concat([Buffer.from('#!AMR\n', 'latin1'), Buffer.alloc(32)]);

function fakeService() {
  const uploads: any[] = [];
  const self = {
    configService: { get: () => ({}) },
    logger: { verbose: () => undefined },
    getIdMedia: async (media: any) => {
      uploads.push({ ...media });
      return 'media-id';
    },
  };
  return { self, uploads };
}

describe('BusinessStartupService.processAudio (base64, no audio converter)', () => {
  it('uploads Ogg/Opus voice notes as audio/ogg with the opus codec, not audio/mpeg', async () => {
    const { self, uploads } = fakeService();
    const result = await BusinessStartupService.prototype.processAudio.call(
      self,
      oggOpus.toString('base64'),
      '+55 11 90000-0000',
      undefined,
    );

    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].mimetype, 'audio/ogg; codecs=opus');
    assert.match(uploads[0].fileName, /\.ogg$/);
    assert.equal(result.mimetype, 'audio/ogg; codecs=opus');
    assert.equal(result.id, 'media-id');
  });

  it('does not label Ogg/Vorbis as audio/ogg, which Meta only accepts with Opus', async () => {
    const { self, uploads } = fakeService();
    const result = await BusinessStartupService.prototype.processAudio.call(
      self,
      oggVorbis.toString('base64'),
      '5511900000000',
      undefined,
    );

    assert.equal(uploads[0].mimetype, 'audio/mpeg');
    assert.match(uploads[0].fileName, /\.mp3$/);
    assert.equal(result.mimetype, 'audio/mpeg');
  });

  it('keeps MP3 uploads as audio/mpeg', async () => {
    const { self, uploads } = fakeService();
    const result = await BusinessStartupService.prototype.processAudio.call(
      self,
      mp3Id3.toString('base64'),
      '5511900000000',
      undefined,
    );

    assert.equal(uploads[0].mimetype, 'audio/mpeg');
    assert.match(uploads[0].fileName, /\.mp3$/);
    assert.equal(result.mimetype, 'audio/mpeg');
  });
});

describe('detectAudioType', () => {
  it('recognises the containers accepted by the Cloud API', () => {
    assert.deepEqual(detectAudioType(oggOpus), { mimetype: 'audio/ogg; codecs=opus', extension: 'ogg' });
    assert.deepEqual(detectAudioType(mp3Id3), { mimetype: 'audio/mpeg', extension: 'mp3' });
    assert.deepEqual(detectAudioType(mp3Frame), { mimetype: 'audio/mpeg', extension: 'mp3' });
    assert.deepEqual(detectAudioType(aacAdts), { mimetype: 'audio/aac', extension: 'aac' });
    assert.deepEqual(detectAudioType(m4a), { mimetype: 'audio/mp4', extension: 'm4a' });
    assert.deepEqual(detectAudioType(amr), { mimetype: 'audio/amr', extension: 'amr' });
  });

  it('only treats Ogg as supported when the first page carries OpusHead', () => {
    assert.deepEqual(detectAudioType(oggVorbis), { mimetype: 'audio/mpeg', extension: 'mp3' });
    assert.deepEqual(detectAudioType(oggOpus.subarray(0, 30)), { mimetype: 'audio/mpeg', extension: 'mp3' });
  });

  it('falls back to audio/mpeg for unknown or empty input', () => {
    assert.deepEqual(detectAudioType(Buffer.from('hello world')), { mimetype: 'audio/mpeg', extension: 'mp3' });
    assert.deepEqual(detectAudioType(Buffer.alloc(0)), { mimetype: 'audio/mpeg', extension: 'mp3' });
  });
});
