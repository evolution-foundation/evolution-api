import { describe, expect, it } from 'vitest';

import { AudioConversionError, convertAudioToOggOpus } from '@utils/convertAudioToOggOpus';
import { readOpusHead } from '@utils/detectAudioType';

import { decodedSeconds, SAMPLE_SECONDS, stereoOpusSample, vorbisSample } from './fixtures/audio';

const failure = (promise: Promise<Buffer>) => promise.then(() => undefined).catch((error) => error);

describe('convertAudioToOggOpus', () => {
  it('converts to mono Ogg/Opus and keeps the audio', async () => {
    for (const input of [vorbisSample, stereoOpusSample]) {
      const output = await convertAudioToOggOpus(input);
      expect(readOpusHead(output)).toEqual({ channels: 1, mappingFamily: 0 });
      expect(decodedSeconds(output)).toBeCloseTo(SAMPLE_SECONDS, 1);
    }
  });

  it('stops ffmpeg when the output grows past the limit', async () => {
    const error = await failure(convertAudioToOggOpus(vorbisSample, { maxOutputBytes: 64 }));
    expect(error).toBeInstanceOf(AudioConversionError);
    expect(error.reason).toBe('too_large');
  });

  it('stops ffmpeg when it runs past the timeout', async () => {
    const error = await failure(convertAudioToOggOpus(vorbisSample, { timeoutMs: 1 }));
    expect(error).toBeInstanceOf(AudioConversionError);
    expect(error.reason).toBe('timeout');
  });

  it('reports input ffmpeg cannot read as unreadable', async () => {
    const error = await failure(convertAudioToOggOpus(Buffer.from('OggS not really')));
    expect(error).toBeInstanceOf(AudioConversionError);
    expect(error.reason).toBe('unreadable');
  });

  it('reports an ffmpeg that cannot run as failed, not as bad input', async () => {
    const error = await failure(convertAudioToOggOpus(vorbisSample, { ffmpegPath: '/nonexistent/ffmpeg' }));
    expect(error).toBeInstanceOf(AudioConversionError);
    expect(error.reason).toBe('failed');
  });
});
