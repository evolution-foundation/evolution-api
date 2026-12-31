import { describe, expect, it, vi } from 'vitest';

import { addMappedIdentities, matchGroupsByParticipant, parseParticipant } from '@utils/groupParticipantMatch';

// Fictitious numbers, split so no real-looking number sits in the source.
const phone = ['5511', '987654321'].join('');
const phoneWithoutNine = '5511' + phone.slice(5);
const otherPhone = ['5511', '977770000'].join('');
const phoneJid = `${phone}@s.whatsapp.net`;
const lidDigits = ['1000000', '00000001'].join('');
const otherLidDigits = ['1000000', '00000002'].join('');
const lid = `${lidDigits}@lid`;
const otherLid = `${otherLidDigits}@lid`;
const thirdLid = ['1000000', '00000003'].join('') + '@lid';
const groupJid = ['1203630', '00000001'].join('') + '@g.us';
const otherGroupJid = ['1203630', '00000002'].join('') + '@g.us';
const thirdGroupJid = ['1203630', '00000003'].join('') + '@g.us';

describe('parseParticipant', () => {
  it('keeps the digits of a formatted phone number and adds the Brazilian ninth-digit variants', () => {
    const candidates = parseParticipant('+55 (11) 98765-4321');

    expect(candidates).not.toBeNull();
    expect([...candidates.phones].sort()).toEqual([phone, phoneWithoutNine].sort());
    expect(candidates.lids.size).toBe(0);
  });

  it('adds the ninth digit when the input has the Brazilian number without it', () => {
    const candidates = parseParticipant(phoneWithoutNine);

    expect(candidates.phones.has(phone)).toBe(true);
  });

  it('does not add a ninth digit to a landline', () => {
    const landline = ['5511', '23456789'].join('');
    const candidates = parseParticipant(landline);

    expect([...candidates.phones]).toEqual([landline]);
  });

  it('does not add Brazilian variants to an international number prefixed with +', () => {
    const other = ['1415', '5550123'].join('');
    const candidates = parseParticipant(`+${other}`);

    expect([...candidates.phones]).toEqual([other]);
  });

  it('treats a bare Brazilian national number as DDD + number', () => {
    const candidates = parseParticipant('(11) 98765-4321');

    expect(candidates.phones.has(phone)).toBe(true);
    expect(candidates.phones.has(phoneWithoutNine)).toBe(true);
  });

  it('adds the country code to a bare national number from DDD 55', () => {
    const localDdd55 = ['55', '9', '87654321'].join('');
    const candidates = parseParticipant(localDdd55);

    expect(candidates.phones.has(`55${localDdd55}`)).toBe(true);
    expect(candidates.phones.has(`55${localDdd55.slice(0, 2)}${localDdd55.slice(3)}`)).toBe(true);
  });

  it('accepts a phone JID and drops the device suffix', () => {
    const candidates = parseParticipant(`${phone}:4@s.whatsapp.net`);

    expect(candidates.phones.has(phone)).toBe(true);
    expect(candidates.lids.size).toBe(0);
  });

  it('treats a LID as a LID and drops the device suffix', () => {
    const candidates = parseParticipant(lid.replace('@', ':7@'));

    expect([...candidates.lids]).toEqual([lid]);
    expect(candidates.phones.size).toBe(0);
  });

  it.each([
    ['blank', '   '],
    ['too short', '1234'],
    ['letters', 'abcde'],
    ['a group JID', groupJid],
    ['another JID domain', `${phone}@c.us`],
    ['unexpected characters', `${phone}/../x`],
    ['too many digits', `${phone}${phone}`],
    ['repeated separators', '5511--987654321'],
    ['misplaced parentheses', '+55 )11( 98765-4321'],
    ['unbalanced parentheses', '+55 (11)) 98765-4321'],
    ['trailing separator', `${phone}-`],
    ['a non-string', 5511987654321],
    ['null', null],
  ])('returns null for %s', (_name, value) => {
    expect(parseParticipant(value)).toBeNull();
  });

  it.each([
    ['Mexico', ['52', '1', '5512345678'].join(''), ['52', '5512345678'].join('')],
    ['Argentina', ['54', '9', '1112345678'].join(''), ['54', '1112345678'].join('')],
  ])('adds the canonical %s variant without the extra mobile digit', (_name, input, canonical) => {
    const candidates = parseParticipant(input);

    expect(candidates).not.toBeNull();
    expect(candidates.phones.has(input)).toBe(true);
    expect(candidates.phones.has(canonical)).toBe(true);
  });
});

describe('matchGroupsByParticipant', () => {
  it('matches by phoneNumber when the participant id is a LID', () => {
    const candidates = parseParticipant(phone);
    const groups = [{ id: groupJid, subject: 'Equipe', participants: [{ id: lid, phoneNumber: phoneJid }] }];

    expect(matchGroupsByParticipant(groups, candidates)).toEqual([{ id: groupJid, subject: 'Equipe' }]);
  });

  it('matches by id when the participant only carries a phone JID', () => {
    const candidates = parseParticipant(phone);

    expect(
      matchGroupsByParticipant([{ id: groupJid, subject: 'Equipe', participants: [{ id: phoneJid }] }], candidates),
    ).toEqual([{ id: groupJid, subject: 'Equipe' }]);
  });

  it('matches the number with and without the ninth digit in both directions', () => {
    const byFullPhone = matchGroupsByParticipant(
      [{ id: groupJid, subject: 'Equipe', participants: [{ id: `${phoneWithoutNine}@s.whatsapp.net` }] }],
      parseParticipant(phone),
    );
    const byNumberWithoutNine = matchGroupsByParticipant(
      [{ id: groupJid, subject: 'Equipe', participants: [{ id: phoneJid }] }],
      parseParticipant(phoneWithoutNine),
    );

    expect(byFullPhone).toEqual([{ id: groupJid, subject: 'Equipe' }]);
    expect(byNumberWithoutNine).toEqual([{ id: groupJid, subject: 'Equipe' }]);
  });

  it('matches Mexican and Argentinian mobile numbers listing the canonical number without the extra digit', () => {
    const mexico = ['52', '1', '5512345678'].join('');
    const mexicoCanonical = ['52', '5512345678'].join('');
    const argentina = ['54', '9', '1112345678'].join('');
    const argentinaCanonical = ['54', '1112345678'].join('');

    expect(
      matchGroupsByParticipant(
        [{ id: groupJid, subject: 'Mexico', participants: [{ id: `${mexicoCanonical}@s.whatsapp.net` }] }],
        parseParticipant(mexico),
      ),
    ).toEqual([{ id: groupJid, subject: 'Mexico' }]);
    expect(
      matchGroupsByParticipant(
        [{ id: otherGroupJid, subject: 'Argentina', participants: [{ id: `${argentinaCanonical}@s.whatsapp.net` }] }],
        parseParticipant(argentina),
      ),
    ).toEqual([{ id: otherGroupJid, subject: 'Argentina' }]);
  });

  it('never compares phone digits against LID digits', () => {
    const collidingLid = `${phone}@lid`;
    const groups = [{ id: groupJid, subject: 'Só LID', participants: [{ id: collidingLid, lid: collidingLid }] }];

    expect(matchGroupsByParticipant(groups, parseParticipant(phone))).toEqual([]);
    expect(matchGroupsByParticipant(groups, parseParticipant(collidingLid))).toEqual([
      { id: groupJid, subject: 'Só LID' },
    ]);
  });

  it('matches a LID query ignoring the device suffix on either side', () => {
    const groups = [{ id: groupJid, subject: 'Equipe', participants: [{ id: lid.replace('@', ':3@') }] }];

    expect(matchGroupsByParticipant(groups, parseParticipant(lid))).toEqual([{ id: groupJid, subject: 'Equipe' }]);
  });

  it('propagates phone and LID links across group metadata until no new identity appears', () => {
    const groups = [
      {
        id: thirdGroupJid,
        subject: 'Three hops away',
        participants: [{ id: thirdLid, phoneNumber: `${otherPhone}@s.whatsapp.net` }],
      },
      {
        id: otherGroupJid,
        subject: 'Bridge',
        participants: [{ id: otherLid, phoneNumber: `${otherPhone}@s.whatsapp.net` }],
      },
      {
        id: groupJid,
        subject: 'First hop',
        participants: [{ id: otherLid, phoneNumber: phoneJid }],
      },
    ];

    // otherPhone links otherLid to the third LID; the query phone links to otherLid in the last group.
    const matches = matchGroupsByParticipant(groups, parseParticipant(phone));

    expect(matches.map((group) => group.id)).toEqual([thirdGroupJid, otherGroupJid, groupJid]);
  });

  it('returns only id and subject, falling back to an empty subject, and skips empty groups', () => {
    const groups = [
      null,
      { id: groupJid, subject: 'Equipe', participants: [{ id: phoneJid }], desc: 'extra' },
      { id: otherGroupJid, subject: undefined, participants: [{ id: phoneJid }] },
      { id: '120363000000000003@g.us', subject: 'Outro', participants: [] },
    ];
    const matches = matchGroupsByParticipant(groups, parseParticipant(phone));

    expect(matches).toEqual([
      { id: groupJid, subject: 'Equipe' },
      { id: otherGroupJid, subject: '' },
    ]);
    expect(Object.keys(matches[0])).toEqual(['id', 'subject']);
  });

  it('returns an empty list when no group matches or when the candidates are empty', () => {
    const groups = [{ id: groupJid, subject: 'Equipe', participants: [{ id: phoneJid }] }];

    expect(matchGroupsByParticipant(groups, parseParticipant(['5511', '900000000'].join('')))).toEqual([]);
    expect(matchGroupsByParticipant(groups, { phones: new Set(), lids: new Set() })).toEqual([]);
  });
});

describe('addMappedIdentities', () => {
  it('resolves a phone to its LID and a LID to its phone through lidMapping', async () => {
    const phoneCandidates = parseParticipant(phone);
    await addMappedIdentities(phoneCandidates, {
      getLIDForPN: vi.fn(async () => lid),
      getPNForLID: vi.fn(async () => null),
    });
    expect(phoneCandidates.lids.has(lid)).toBe(true);

    const lidCandidates = parseParticipant(lid);
    await addMappedIdentities(lidCandidates, {
      getLIDForPN: vi.fn(async () => null),
      getPNForLID: vi.fn(async () => `${phoneWithoutNine}@s.whatsapp.net`),
    });
    expect(lidCandidates.phones.has(phone)).toBe(true);
  });

  it('keeps the candidates unchanged when the mapping fails or is absent', async () => {
    const candidates = parseParticipant(phone);
    const onFailure = vi.fn();
    const mapping = {
      getLIDForPN: vi.fn(async () => {
        throw new Error('mapping unavailable');
      }),
      getPNForLID: vi.fn(async () => {
        throw new Error('mapping unavailable');
      }),
    };

    await expect(addMappedIdentities(candidates, mapping, onFailure)).resolves.toBeUndefined();
    expect([...candidates.phones].sort()).toEqual([phone, phoneWithoutNine].sort());
    expect(candidates.lids.size).toBe(0);
    expect(onFailure).toHaveBeenCalledWith('getLIDForPN', expect.any(Error));

    await expect(addMappedIdentities(candidates, undefined)).resolves.toBeUndefined();
  });

  it('reports a getPNForLID failure through the callback', async () => {
    const candidates = parseParticipant(lid);
    const onFailure = vi.fn();

    await addMappedIdentities(
      candidates,
      {
        getLIDForPN: vi.fn(async () => null),
        getPNForLID: vi.fn(async () => {
          throw new Error('mapping unavailable');
        }),
      },
      onFailure,
    );

    expect(onFailure).toHaveBeenCalledWith('getPNForLID', expect.any(Error));
  });
});
