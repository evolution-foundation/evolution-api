export type AudioType = { mimetype: string; extension: string };

const MPEG: AudioType = { mimetype: 'audio/mpeg', extension: 'mp3' };

/**
 * Detects the container of an audio buffer from its magic bytes, limited to the
 * formats the WhatsApp Cloud API accepts (ogg/opus, mp3, aac, m4a, amr).
 * Unknown content falls back to audio/mpeg, which was the previous behaviour.
 */
export function detectAudioType(buffer: Buffer): AudioType {
  if (!buffer || buffer.length < 4) return MPEG;

  if (buffer.toString('latin1', 0, 4) === 'OggS') {
    return { mimetype: 'audio/ogg', extension: 'ogg' };
  }

  if (buffer.toString('latin1', 0, 5) === '#!AMR') {
    return { mimetype: 'audio/amr', extension: 'amr' };
  }

  if (buffer.length >= 8 && buffer.toString('latin1', 4, 8) === 'ftyp') {
    return { mimetype: 'audio/mp4', extension: 'm4a' };
  }

  if (buffer.toString('latin1', 0, 3) === 'ID3') return MPEG;

  // ADTS (raw AAC): 12-bit sync word plus layer bits 00; MPEG audio frames use layer bits != 00.
  if (buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0) {
    return { mimetype: 'audio/aac', extension: 'aac' };
  }

  return MPEG;
}
