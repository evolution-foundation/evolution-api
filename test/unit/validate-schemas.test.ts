import { describe, expect, it } from 'vitest';
import { validate } from 'jsonschema';

import { readMessageSchema, whatsappNumberSchema } from '@validate/chat.schema';
import { groupParticipantQuerySchema, updateParticipantsSchema } from '@validate/group.schema';
import { textMessageSchema } from '@validate/message.schema';

describe('textMessageSchema', () => {
  const base = { number: '5511999999999', text: 'olá' };

  it('accepts the minimal payload', () => {
    expect(validate(base, textMessageSchema).valid).toBe(true);
  });

  it('requires number and text', () => {
    const v = validate({ number: '5511999999999' }, textMessageSchema);
    expect(v.valid).toBe(false);
    expect(v.errors.map((e) => e.name)).toContain('required');
  });

  it('rejects delay that is not an integer', () => {
    expect(validate({ ...base, delay: 1.5 }, textMessageSchema).valid).toBe(false);
    expect(validate({ ...base, delay: 1000 }, textMessageSchema).valid).toBe(true);
  });

  it('rejects mentioned entries that are not numeric strings', () => {
    expect(validate({ ...base, mentioned: ['abc'] }, textMessageSchema).valid).toBe(false);
    expect(validate({ ...base, mentioned: ['5511999999999'] }, textMessageSchema).valid).toBe(true);
  });

  it('rejects duplicated mentions and an empty mentioned list', () => {
    expect(validate({ ...base, mentioned: ['5511999999999', '5511999999999'] }, textMessageSchema).valid).toBe(false);
    expect(validate({ ...base, mentioned: [] }, textMessageSchema).valid).toBe(false);
  });

  it('exposes the schema description in the error message', () => {
    const v = validate({ ...base, mentioned: ['abc'] }, textMessageSchema);
    expect(v.errors.map((e) => e.schema['description'])).toContain('"mentioned" must be an array of numeric strings');
  });
});

describe('whatsappNumberSchema', () => {
  it('requires at least one unique number', () => {
    expect(validate({ numbers: ['5511999999999'] }, whatsappNumberSchema).valid).toBe(true);
    expect(validate({ numbers: [] }, whatsappNumberSchema).valid).toBe(false);
    expect(validate({ numbers: ['5511999999999', '5511999999999'] }, whatsappNumberSchema).valid).toBe(false);
  });
});

describe('readMessageSchema', () => {
  const ok = { id: 'ABC', fromMe: false, remoteJid: '5511999999999@s.whatsapp.net' };

  it('accepts a list of read receipts with id, fromMe and remoteJid', () => {
    expect(validate({ readMessages: [ok] }, readMessageSchema).valid).toBe(true);
  });

  // Known gap: isNotEmpty() puts minLength behind an `if` on propertyNames, which only
  // matches when every key of the item is in the enum. With fromMe present the check is
  // skipped, so an empty id is accepted. it.fails keeps this visible until the schema is fixed.
  it.fails('rejects an entry with an empty id', () => {
    expect(validate({ readMessages: [{ ...ok, id: '' }] }, readMessageSchema).valid).toBe(false);
  });

  it('rejects an entry missing fromMe', () => {
    const { fromMe: _omit, ...rest } = ok;
    expect(validate({ readMessages: [rest] }, readMessageSchema).valid).toBe(false);
  });
});

describe('updateParticipantsSchema', () => {
  const base = {
    groupJid: ['1203630', '00000001'].join('') + '@g.us',
    action: 'add',
    participants: [['5511', '900000002'].join('')],
  };

  it('accepts the invite fallback options', () => {
    expect(
      validate({ ...base, inviteOnAddFailure: true, inviteCaption: 'Entre no grupo' }, updateParticipantsSchema).valid,
    ).toBe(true);
  });

  it('rejects inviteOnAddFailure that is not a boolean', () => {
    expect(validate({ ...base, inviteOnAddFailure: 'yes' }, updateParticipantsSchema).valid).toBe(false);
  });
});

describe('groupParticipantQuerySchema', () => {
  const phone = ['5511', '987654321'].join('');
  const lid = ['1000000', '00000001'].join('') + '@lid';

  it.each([
    phone,
    `+${phone}`,
    '+55 (11) 98765-4321',
    '+55 11 98765-4321',
    '(11) 98765-4321',
    `${phone}@s.whatsapp.net`,
    `${phone}:4@s.whatsapp.net`,
    lid,
    lid.replace('@', ':2@'),
  ])('accepts %s', (participant) => {
    expect(validate({ participant }, groupParticipantQuerySchema).valid).toBe(true);
  });

  it.each([
    ['a missing participant', {}],
    ['an empty participant', { participant: '' }],
    ['a blank participant', { participant: '       ' }],
    ['a participant that is too short', { participant: '1234' }],
    ['letters', { participant: 'abcde' }],
    ['a group JID', { participant: ['1203630', '00000001'].join('') + '@g.us' }],
    ['another JID domain', { participant: `${phone}@c.us` }],
    ['unexpected characters', { participant: `${phone}/../x` }],
    ['too many digits', { participant: `${phone}${phone}` }],
    ['repeated separators', { participant: '5511--987654321' }],
    ['misplaced parentheses', { participant: '+55 )11( 98765-4321' }],
    ['unbalanced parentheses', { participant: '+55 (11)) 98765-4321' }],
    ['trailing separator', { participant: `${phone}-` }],
    ['a participant that is not a string', { participant: 5511987654321 }],
  ])('rejects %s', (_name, body) => {
    expect(validate(body, groupParticipantQuerySchema).valid).toBe(false);
  });
});
