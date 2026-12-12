export type AudioType = { mimetype: string; extension: string };

const MPEG: AudioType = { mimetype: 'audio/mpeg', extension: 'mp3' };

/** Ogg with the Opus codec: the only Ogg audio the Cloud API accepts, and the only format it plays as a voice note. */
export const OGG_OPUS: AudioType = { mimetype: 'audio/ogg; codecs=opus', extension: 'ogg' };

// Ogg page header: 'OggS', version, header type, granule (8), serial (4), sequence (4), CRC (4), segment count.
const OGG_PAGE_HEADER_SIZE = 27;
const OGG_BEGINNING_OF_STREAM = 0x02;

// Opus identification header (RFC 7845, section 5.1): 'OpusHead', version, channel count, pre-skip (2),
// input sample rate (4), output gain (2), mapping family; families other than 0 add a stream count,
// a coupled stream count and one mapping byte per channel.
const OPUS_HEAD_SIZE = 19;

/** Whether the buffer starts with an Ogg page, whatever codec the stream carries. */
export function isOgg(buffer: Buffer): boolean {
  return !!buffer && buffer.length >= 4 && buffer.toString('latin1', 0, 4) === 'OggS';
}

export type OpusHead = { channels: number; mappingFamily: number };

/**
 * Reads the Opus identification header from the first page of an Ogg stream. The first page of an
 * Ogg/Opus stream holds only that header, which starts with the 'OpusHead' magic right after the
 * segment table. Returns undefined unless the header is complete and describes a stream that a
 * decoder can play (RFC 7845, sections 5.1 and 5.1.1).
 */
export function readOpusHead(buffer: Buffer): OpusHead | undefined {
  if (!isOgg(buffer) || buffer.length <= OGG_PAGE_HEADER_SIZE) return undefined;
  if (buffer[4] !== 0 || !(buffer[5] & OGG_BEGINNING_OF_STREAM)) return undefined;

  const segments = buffer[OGG_PAGE_HEADER_SIZE - 1];
  const start = OGG_PAGE_HEADER_SIZE + segments;
  if (!segments || buffer.length < start) return undefined;

  // The first packet ends at the first lacing value below 255.
  let packetLength = 0;
  let complete = false;
  for (let index = 0; index < segments && !complete; index++) {
    const size = buffer[OGG_PAGE_HEADER_SIZE + index];
    packetLength += size;
    complete = size < 255;
  }
  if (!complete || packetLength < OPUS_HEAD_SIZE || buffer.length < start + packetLength) return undefined;
  if (buffer.toString('latin1', start, start + 8) !== 'OpusHead') return undefined;

  // Versions 0-15 share the major version and stay compatible; a longer header must not be rejected for its length.
  const version = buffer[start + 8];
  const channels = buffer[start + 9];
  const mappingFamily = buffer[start + 18];
  if (version > 15 || channels === 0) return undefined;

  // Family 0: one stream, mono or stereo, with no channel mapping table.
  if (mappingFamily === 0) return channels <= 2 ? { channels, mappingFamily } : undefined;

  // Family 1 (Vorbis channel order) covers 1 to 8 channels.
  if (mappingFamily === 1 && channels > 8) return undefined;

  // Other families add a channel mapping table: stream count, coupled stream count, one entry per channel.
  if (packetLength < OPUS_HEAD_SIZE + 2 + channels) return undefined;
  const streams = buffer[start + 19];
  const coupledStreams = buffer[start + 20];
  if (streams === 0 || coupledStreams > streams || streams + coupledStreams > 255) return undefined;

  // Each entry names a decoded channel (below streams + coupled streams) or 255 for silence.
  for (let index = 0; index < channels; index++) {
    const entry = buffer[start + 21 + index];
    if (entry !== 255 && entry >= streams + coupledStreams) return undefined;
  }

  return { channels, mappingFamily };
}

/**
 * Identifies the container of an audio buffer from its magic bytes, limited to the
 * formats the WhatsApp Cloud API accepts (ogg/opus, mp3, aac, m4a, amr).
 * Returns undefined for content it does not recognise, including Ogg with a codec other than Opus.
 */
export function sniffAudioType(buffer: Buffer): AudioType | undefined {
  if (!buffer || buffer.length < 4) return undefined;

  if (isOgg(buffer)) return readOpusHead(buffer) ? OGG_OPUS : undefined;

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

  // MPEG audio frame without an ID3 tag: 11-bit sync word and a layer other than the reserved 00.
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0 && (buffer[1] & 0x06) !== 0) return MPEG;

  return undefined;
}

/**
 * Detects the container of an audio buffer from its magic bytes.
 * Meta only accepts Ogg with the Opus codec ("base audio/ogg not supported"), so Opus is
 * labelled with its codec, while other Ogg codecs (e.g. Vorbis) and unknown content fall
 * back to audio/mpeg, which was the previous behaviour.
 */
export function detectAudioType(buffer: Buffer): AudioType {
  return sniffAudioType(buffer) ?? MPEG;
}
