import { describe, expect, it } from 'vitest';

import { createJid } from '@utils/createJid';

describe('createJid', () => {
  it('keeps JIDs that already carry a WhatsApp server suffix', () => {
    expect(createJid('5511999999999@s.whatsapp.net')).toBe('5511999999999@s.whatsapp.net');
    expect(createJid('120363012345678901@g.us')).toBe('120363012345678901@g.us');
    expect(createJid('123456789012345@lid')).toBe('123456789012345@lid');
    expect(createJid('120363012345678901@newsletter')).toBe('120363012345678901@newsletter');
    expect(createJid('status@broadcast')).toBe('status@broadcast');
  });

  it('keeps a business-scoped user ID (BSUID) of the Cloud API whole, parent BSUIDs included', () => {
    expect(createJid('US.13491208655302741918')).toBe('US.13491208655302741918');
    expect(createJid('DO.937659916066542')).toBe('DO.937659916066542');
    expect(createJid('US.ENT.11815799212886844830')).toBe('US.ENT.11815799212886844830');
  });

  it('strips the device suffix before normalizing', () => {
    expect(createJid('5511999999999:12@s.whatsapp.net')).toBe('5511999999999@s.whatsapp.net');
  });

  it('removes spaces, plus sign and parentheses from formatted numbers', () => {
    expect(createJid('+55 (11) 99999-9999')).toBe('5511999999999@s.whatsapp.net');
  });

  it('turns an 18+ digit number into a group JID', () => {
    expect(createJid('120363012345678901')).toBe('120363012345678901@g.us');
  });

  it('turns a dashed group id of 24+ characters into a group JID', () => {
    expect(createJid('5511999999999-1600000000')).toBe('5511999999999-1600000000@g.us');
  });

  it('keeps a Brazilian mobile number with the 9th digit when DDD is below 31', () => {
    expect(createJid('5511999999999')).toBe('5511999999999@s.whatsapp.net');
  });

  it('drops the 9th digit of a Brazilian mobile number when DDD is 31 or above and the digit is 7+', () => {
    expect(createJid('5585999999999')).toBe('558599999999@s.whatsapp.net');
  });

  it('drops the extra digit after the country code for Mexican numbers with 13 digits', () => {
    expect(createJid('5215512345678')).toBe('525512345678@s.whatsapp.net');
  });

  it('leaves Mexican numbers that are not 13 digits untouched', () => {
    expect(createJid('525512345678')).toBe('525512345678@s.whatsapp.net');
  });

  it('leaves numbers from other countries untouched', () => {
    expect(createJid('14155550100')).toBe('14155550100@s.whatsapp.net');
  });
});
