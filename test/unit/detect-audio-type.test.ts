import { describe, expect, it } from 'vitest';

import { detectAudioType } from '@utils/detectAudioType';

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
const mpeg = { mimetype: 'audio/mpeg', extension: 'mp3' };

describe('detectAudioType', () => {
  it('recognises the containers accepted by the Cloud API', () => {
    expect(detectAudioType(oggOpus)).toEqual({ mimetype: 'audio/ogg; codecs=opus', extension: 'ogg' });
    expect(detectAudioType(mp3Id3)).toEqual(mpeg);
    expect(detectAudioType(mp3Frame)).toEqual(mpeg);
    expect(detectAudioType(aacAdts)).toEqual({ mimetype: 'audio/aac', extension: 'aac' });
    expect(detectAudioType(m4a)).toEqual({ mimetype: 'audio/mp4', extension: 'm4a' });
    expect(detectAudioType(amr)).toEqual({ mimetype: 'audio/amr', extension: 'amr' });
  });

  it('only treats Ogg as supported when the first page carries OpusHead', () => {
    expect(detectAudioType(oggVorbis)).toEqual(mpeg);
    expect(detectAudioType(oggOpus.subarray(0, 30))).toEqual(mpeg);
  });

  it('falls back to audio/mpeg for unknown or empty input', () => {
    expect(detectAudioType(Buffer.from('hello world'))).toEqual(mpeg);
    expect(detectAudioType(Buffer.alloc(0))).toEqual(mpeg);
  });
});
