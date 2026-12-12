import { describe, expect, it } from 'vitest';

import { detectAudioType, OGG_OPUS, readOpusHead, sniffAudioType } from '@utils/detectAudioType';

import {
  aacAdts,
  amr,
  m4a,
  mp3Frame,
  mp3Id3,
  oggOpus,
  oggPage,
  oggVorbis,
  opusHead,
  stereoOpusSample,
} from './fixtures/audio';

const MPEG = { mimetype: 'audio/mpeg', extension: 'mp3' };

describe('detectAudioType', () => {
  it('recognises the containers accepted by the Cloud API', () => {
    expect(detectAudioType(oggOpus)).toEqual(OGG_OPUS);
    expect(detectAudioType(mp3Id3)).toEqual(MPEG);
    expect(detectAudioType(mp3Frame)).toEqual(MPEG);
    expect(detectAudioType(aacAdts)).toEqual({ mimetype: 'audio/aac', extension: 'aac' });
    expect(detectAudioType(m4a)).toEqual({ mimetype: 'audio/mp4', extension: 'm4a' });
    expect(detectAudioType(amr)).toEqual({ mimetype: 'audio/amr', extension: 'amr' });
  });

  it('only treats Ogg as supported when the first page carries OpusHead', () => {
    expect(detectAudioType(oggVorbis)).toEqual(MPEG);
    expect(detectAudioType(oggOpus.subarray(0, 30))).toEqual(MPEG);
  });

  it('falls back to audio/mpeg for unknown or empty input, which sniffAudioType reports as unknown', () => {
    expect(detectAudioType(Buffer.from('hello world'))).toEqual(MPEG);
    expect(detectAudioType(Buffer.alloc(0))).toEqual(MPEG);
    expect(sniffAudioType(Buffer.from('hello world'))).toBeUndefined();
  });
});

describe('readOpusHead', () => {
  it('reads the channel count and mapping family', () => {
    expect(readOpusHead(oggOpus)).toEqual({ channels: 1, mappingFamily: 0 });
    expect(readOpusHead(stereoOpusSample)).toEqual({ channels: 2, mappingFamily: 0 });
    expect(readOpusHead(oggVorbis)).toBeUndefined();
    expect(readOpusHead(mp3Id3)).toBeUndefined();
  });

  it('accepts the Opus headers a decoder can play', () => {
    // A longer header with the same major version must not be rejected for its length (RFC 7845, 5.1).
    expect(readOpusHead(oggPage(Buffer.concat([opusHead(2), Buffer.alloc(4)])))).toEqual({
      channels: 2,
      mappingFamily: 0,
    });
    // Mapping family 1 adds the stream counts and one mapping byte per channel; 255 marks a silent channel.
    expect(readOpusHead(oggPage(opusHead(6, 1, [4, 2, 0, 4, 1, 2, 3, 5])))).toEqual({ channels: 6, mappingFamily: 1 });
    expect(readOpusHead(oggPage(opusHead(2, 1, [1, 0, 0, 255])))).toEqual({ channels: 2, mappingFamily: 1 });
  });

  it('rejects incomplete headers and headers that describe no playable stream', () => {
    expect(readOpusHead(oggPage(opusHead(0)))).toBeUndefined(); // no channels
    expect(readOpusHead(oggPage(opusHead(3)))).toBeUndefined(); // family 0 is mono or stereo
    expect(readOpusHead(oggPage(opusHead(6, 1, [4, 2])))).toBeUndefined(); // truncated mapping table
  });

  it('rejects channel mapping tables that break RFC 7845, section 5.1.1', () => {
    expect(readOpusHead(oggPage(opusHead(1, 1, [0, 0, 0])))).toBeUndefined(); // no streams
    expect(readOpusHead(oggPage(opusHead(2, 1, [1, 2, 0, 1])))).toBeUndefined(); // more coupled streams than streams
    expect(readOpusHead(oggPage(opusHead(2, 1, [1, 0, 0, 7])))).toBeUndefined(); // index beyond the decoded channels
    expect(readOpusHead(oggPage(opusHead(9, 1, [9, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8])))).toBeUndefined(); // family 1: 1-8
  });
});
