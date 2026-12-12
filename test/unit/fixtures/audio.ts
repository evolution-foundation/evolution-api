import ffmpegPath from '@ffmpeg-installer/ffmpeg';
import { execFileSync } from 'node:child_process';

// Synthetic headers: enough bytes for the magic numbers, no real audio.
// First Ogg page: 27-byte header ending in the segment count, a one-entry segment table, then the codec header.
export const oggPage = (packet: Buffer) =>
  Buffer.concat([
    Buffer.from('OggS', 'latin1'),
    Buffer.from([0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, packet.length]),
    packet,
    Buffer.alloc(32),
  ]);

// OpusHead: magic, version 1, channel count, then pre-skip, sample rate and gain (zeroed) and the mapping family.
export const opusHead = (channels: number, mappingFamily = 0, extra: number[] = []) =>
  Buffer.concat([
    Buffer.from('OpusHead', 'latin1'),
    Buffer.from([1, channels]),
    Buffer.alloc(8),
    Buffer.from([mappingFamily, ...extra]),
  ]);

export const oggOpus = oggPage(opusHead(1));
export const oggVorbis = oggPage(Buffer.concat([Buffer.from([1]), Buffer.from('vorbis', 'latin1'), Buffer.alloc(23)]));
export const mp3Id3 = Buffer.concat([
  Buffer.from('ID3', 'latin1'),
  Buffer.from([4, 0, 0, 0, 0, 0, 0]),
  Buffer.alloc(32),
]);
export const mp3Frame = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(32)]);
export const aacAdts = Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80]), Buffer.alloc(32)]);
export const m4a = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A ', 'latin1'), Buffer.alloc(32)]);
export const amr = Buffer.concat([Buffer.from('#!AMR\n', 'latin1'), Buffer.alloc(32)]);

// Real audio, encoded with the ffmpeg the API bundles: a 0.25 s tone.
export const SAMPLE_SECONDS = 0.25;
const encode = (channels: number, codec: string) =>
  execFileSync(ffmpegPath.path, [
    ...['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=600:duration=${SAMPLE_SECONDS}`],
    ...['-ac', String(channels), '-c:a', codec, '-f', 'ogg', 'pipe:1'],
  ]);
export const vorbisSample = encode(1, 'libvorbis');
export const stereoOpusSample = encode(2, 'libopus');

/** Decodes audio with ffmpeg and returns its duration in seconds, so a test can tell real audio from a bare header. */
export function decodedSeconds(audio: Buffer): number {
  const pcm = execFileSync(
    ffmpegPath.path,
    ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-f', 's16le', '-ac', '1', '-ar', '48000', 'pipe:1'],
    { input: audio },
  );
  return pcm.length / 2 / 48000;
}
