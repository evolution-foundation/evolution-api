import { describe, expect, it } from 'vitest';

import { normalizeFileName, resolveMentionsEveryOne } from '@utils/normalizeSendMessageOptions';

describe('normalizeFileName', () => {
  it('accepts the lowercase filename that image senders use', () => {
    expect(normalizeFileName({ filename: 'a.pdf' } as any)).toEqual({ filename: 'a.pdf', fileName: 'a.pdf' });
  });

  it('keeps fileName as it is', () => {
    expect(normalizeFileName({ fileName: 'a.pdf' })).toEqual({ fileName: 'a.pdf' });
  });

  it('prefers fileName when both are sent', () => {
    expect(normalizeFileName({ fileName: 'a.pdf', filename: 'b.pdf' } as any).fileName).toBe('a.pdf');
  });

  it('returns empty input untouched', () => {
    expect(normalizeFileName(null)).toBeNull();
  });
});

describe('resolveMentionsEveryOne', () => {
  it('mentions everyone with mentionsEveryOne or the legacy everyOne', () => {
    expect(resolveMentionsEveryOne({ mentionsEveryOne: true })).toBe(true);
    expect(resolveMentionsEveryOne({ everyOne: true })).toBe(true);
  });

  it('does not mention everyone otherwise', () => {
    expect(resolveMentionsEveryOne({ mentionsEveryOne: false })).toBe(false);
    expect(resolveMentionsEveryOne({})).toBe(false);
    expect(resolveMentionsEveryOne(undefined)).toBe(false);
  });
});
