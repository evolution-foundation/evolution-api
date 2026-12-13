export type AudioType = { mimetype: string; extension: string };

const MPEG: AudioType = { mimetype: 'audio/mpeg', extension: 'mp3' };

// Ogg page header: 'OggS', version, header type, granule (8), serial (4), sequence (4), CRC (4), segment count.
const OGG_PAGE_HEADER_SIZE = 27;

/**
 * Whether an Ogg stream carries Opus: the first page of an Ogg/Opus stream holds only the
 * identification header, which starts with the 'OpusHead' magic right after the segment table.
 */
function isOggOpus(buffer: Buffer): boolean {
  if (buffer.length <= OGG_PAGE_HEADER_SIZE) return false;
  const start = OGG_PAGE_HEADER_SIZE + buffer[OGG_PAGE_HEADER_SIZE - 1];
  return buffer.length >= start + 8 && buffer.toString('latin1', start, start + 8) === 'OpusHead';
}

/**
 * Detects the container of an audio buffer from its magic bytes, limited to the
 * formats the WhatsApp Cloud API accepts (ogg/opus, mp3, aac, m4a, amr).
 * Meta only accepts Ogg with the Opus codec ("base audio/ogg not supported"), so Opus is
 * labelled with its codec, while other Ogg codecs (e.g. Vorbis) and unknown content fall
 * back to audio/mpeg, which was the previous behaviour.
 */
export function detectAudioType(buffer: Buffer): AudioType {
  if (!buffer || buffer.length < 4) return MPEG;

  if (buffer.toString('latin1', 0, 4) === 'OggS') {
    return isOggOpus(buffer) ? { mimetype: 'audio/ogg; codecs=opus', extension: 'ogg' } : MPEG;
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
