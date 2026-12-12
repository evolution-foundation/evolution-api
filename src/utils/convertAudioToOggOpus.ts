import ffmpegPath from '@ffmpeg-installer/ffmpeg';
import { spawn } from 'child_process';

/** The Cloud API rejects audio larger than 16 MB. */
export const MAX_CLOUD_API_AUDIO_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

// unreadable: ffmpeg ran and rejected the input, a client error. failed: ffmpeg could not run or crashed, a server error.
export type AudioConversionFailure = 'too_large' | 'timeout' | 'unreadable' | 'failed';

export class AudioConversionError extends Error {
  constructor(
    public readonly reason: AudioConversionFailure,
    message: string,
  ) {
    super(message);
    this.name = 'AudioConversionError';
  }
}

export type ConvertAudioOptions = { timeoutMs?: number; maxOutputBytes?: number; ffmpegPath?: string };

// Same encoder settings as the Baileys channel uses for voice notes: mono 48 kHz Opus at 48 kbit/s.
const FFMPEG_ARGS = [
  ...['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn'],
  ...['-c:a', 'libopus', '-b:a', '48k', '-ar', '48000', '-ac', '1', '-application', 'voip'],
  ...['-map_metadata', '-1', '-f', 'ogg', 'pipe:1'],
];

/**
 * Transcodes an audio buffer to mono 48 kHz Ogg/Opus, the voice note format, with the bundled ffmpeg.
 * ffmpeg is killed when it runs longer than timeoutMs or its output grows past maxOutputBytes, so long
 * or hostile input cannot hold the process, its CPU and the output in memory without bound.
 */
export function convertAudioToOggOpus(input: Buffer, options: ConvertAudioOptions = {}): Promise<Buffer> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_CLOUD_API_AUDIO_BYTES;

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let stderr = '';
    let settled = false;

    const ffmpeg = spawn(options.ffmpegPath ?? ffmpegPath.path, FFMPEG_ARGS, { windowsHide: true });

    const finish = (error?: AudioConversionError, output?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        ffmpeg.kill('SIGKILL');
        reject(error);
      } else {
        resolve(output);
      }
    };

    const timer = setTimeout(
      () => finish(new AudioConversionError('timeout', `Audio conversion took longer than ${timeoutMs} ms`)),
      timeoutMs,
    );

    ffmpeg.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        finish(new AudioConversionError('too_large', `Converted audio is larger than ${maxOutputBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    ffmpeg.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });

    // The process could not start, e.g. a missing binary.
    ffmpeg.on('error', (error) => finish(new AudioConversionError('failed', error.message)));

    // 'close' fires once the process exited and its output streams were read.
    ffmpeg.on('close', (code, signal) => {
      if (code === 0) return finish(undefined, Buffer.concat(chunks, outputBytes));
      if (code !== null) {
        return finish(new AudioConversionError('unreadable', `ffmpeg exited with code ${code}: ${stderr.trim()}`));
      }
      finish(new AudioConversionError('failed', `ffmpeg was stopped by ${signal}`));
    });

    // ffmpeg can stop reading before the input ends, e.g. when it rejects it; that surfaces through 'close'.
    ffmpeg.stdin.on('error', () => undefined);
    ffmpeg.stdin.end(input);
  });
}
