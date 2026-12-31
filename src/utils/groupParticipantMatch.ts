// Matching of a phone number or LID against the participants of a WhatsApp group.
// Kept free of Baileys calls so it can be unit tested without a connection.

export type ParticipantCandidates = {
  phones: Set<string>;
  lids: Set<string>;
};

export type GroupParticipantLike = {
  id?: string | null;
  jid?: string | null;
  lid?: string | null;
  phoneNumber?: string | null;
};

export type GroupLike = {
  id: string;
  subject?: string | null;
  participants?: Array<GroupParticipantLike | string | null | undefined> | null;
};

export type GroupSummary = {
  id: string;
  subject: string;
};

export interface LidMappingResolver {
  getLIDForPN?(pn: string): Promise<string | null | undefined>;
  getPNForLID?(lid: string): Promise<string | null | undefined>;
}

const PHONE_DIGITS_RE = /^\d{7,17}$/;
const LID_DIGITS_RE = /^\d{5,25}$/;
const FORMATTED_PHONE_RE =
  /^\+?(?:\d{7,17}|\d{1,3}[ .-]?\(\d{2,4}\)[ .-]?\d{4,5}[ .-]?\d{4}|\(\d{2,4}\)[ .-]?\d{4,5}[ .-]?\d{4}|\d{1,3}[ .-]\d{2,4}[ .-]\d{4,5}[ .-]?\d{4})$/;

const stripDevice = (value: string) => value.replace(/:\d+$/, '');

function splitJid(value: string): { user: string; domain: string } | null {
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return null;
  return { user: value.slice(0, at), domain: value.slice(at + 1) };
}

function lidFromValue(value: unknown, allowBare: boolean): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;

  if (trimmed.includes('@')) {
    const jid = splitJid(trimmed);
    if (!jid || jid.domain !== 'lid') return null;
    const user = stripDevice(jid.user);
    return LID_DIGITS_RE.test(user) ? `${user}@lid` : null;
  }

  if (!allowBare) return null;
  const user = stripDevice(trimmed);
  return LID_DIGITS_RE.test(user) ? `${user}@lid` : null;
}

function phoneDigitsFromValue(value: unknown, allowBare: boolean): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;

  if (trimmed.includes('@')) {
    const jid = splitJid(trimmed);
    if (!jid || jid.domain !== 's.whatsapp.net') return null;
    const user = stripDevice(jid.user);
    return PHONE_DIGITS_RE.test(user) ? user : null;
  }

  if (!allowBare || !FORMATTED_PHONE_RE.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, '');
  return PHONE_DIGITS_RE.test(digits) ? digits : null;
}

// Brazil: the same mobile number may be stored with or without the ninth digit
// (55 + DDD + [9] + 8 digits). Landlines (subscriber starting with 2-5) do not get a ninth digit.
function brazilianNinthDigitVariants(digits: string): string[] {
  if (!digits.startsWith('55')) return [];

  if (digits.length === 13 && digits[4] === '9') return [digits.slice(0, 4) + digits.slice(5)];

  if (digits.length === 12) {
    const firstSubscriberDigit = digits[4];
    if (firstSubscriberDigit >= '6' && firstSubscriberDigit <= '9') {
      return [digits.slice(0, 4) + '9' + digits.slice(4)];
    }
  }

  return [];
}

// Mexico and Argentina mobile numbers may keep an extra mobile digit (1 for Mexico, 9 for Argentina)
// that createJid removes to build the canonical JID. Keep both forms so group metadata matches.
function mexicoArgentinaMobileVariants(digits: string): string[] {
  if ((digits.startsWith('52') || digits.startsWith('54')) && digits.length === 13) {
    return [digits.slice(0, 2) + digits.slice(3)];
  }

  return [];
}

function expandPhoneDigits(digits: string, allowBrazilianNational: boolean): Set<string> {
  const phones = new Set<string>([digits]);

  if (allowBrazilianNational && (digits.length === 10 || digits.length === 11)) {
    // A bare number without "+" and without the country code is treated as a Brazilian national number,
    // including numbers in the DDD 55 (which also starts with 55 but is shorter than a full country-coded number).
    const withCountryCode = `55${digits}`;
    phones.add(withCountryCode);
    brazilianNinthDigitVariants(withCountryCode).forEach((variant) => phones.add(variant));
    return phones;
  }

  if (digits.startsWith('55')) {
    brazilianNinthDigitVariants(digits).forEach((variant) => phones.add(variant));
  }

  mexicoArgentinaMobileVariants(digits).forEach((variant) => phones.add(variant));

  return phones;
}

export function parseParticipant(raw: unknown): ParticipantCandidates | null {
  if (typeof raw !== 'string') return null;

  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;

  if (trimmed.includes('@')) {
    const lid = lidFromValue(trimmed, false);
    if (lid) return { phones: new Set(), lids: new Set([lid]) };

    const digits = phoneDigitsFromValue(trimmed, false);
    if (digits) return { phones: expandPhoneDigits(digits, false), lids: new Set() };

    return null;
  }

  if (!FORMATTED_PHONE_RE.test(trimmed)) return null;

  const digits = trimmed.replace(/\D/g, '');
  if (!PHONE_DIGITS_RE.test(digits)) return null;

  return {
    phones: expandPhoneDigits(digits, !trimmed.startsWith('+')),
    lids: new Set(),
  };
}

export type LidMappingFailureHandler = (operation: 'getLIDForPN' | 'getPNForLID', error: unknown) => void;

export async function addMappedIdentities(
  candidates: ParticipantCandidates,
  lidMapping?: LidMappingResolver | null,
  onFailure?: LidMappingFailureHandler,
): Promise<void> {
  if (!lidMapping) return;

  if (typeof lidMapping.getLIDForPN === 'function') {
    for (const phone of [...candidates.phones]) {
      try {
        const lid = lidFromValue(await lidMapping.getLIDForPN(`${phone}@s.whatsapp.net`), true);
        if (lid) candidates.lids.add(lid);
      } catch (error) {
        // The participant metadata is still used as a fallback when the mapping is unavailable.
        onFailure?.('getLIDForPN', error);
      }
    }
  }

  if (typeof lidMapping.getPNForLID === 'function') {
    for (const lid of [...candidates.lids]) {
      try {
        const digits = phoneDigitsFromValue(await lidMapping.getPNForLID(lid), true);
        if (digits) {
          expandPhoneDigits(digits, false).forEach((phone) => candidates.phones.add(phone));
        }
      } catch (error) {
        // The participant metadata is still used as a fallback when the mapping is unavailable.
        onFailure?.('getPNForLID', error);
      }
    }
  }
}

function collectParticipantIdentities(
  participant: GroupParticipantLike | string | null | undefined,
  phones: Set<string>,
  lids: Set<string>,
) {
  if (!participant) return;

  if (typeof participant === 'string') {
    const lid = lidFromValue(participant, false);
    if (lid) {
      lids.add(lid);
      return;
    }
    const digits = phoneDigitsFromValue(participant, false);
    if (digits) expandPhoneDigits(digits, false).forEach((phone) => phones.add(phone));
    return;
  }

  const explicitLid = lidFromValue(participant.lid, true);
  if (explicitLid) lids.add(explicitLid);

  const phoneNumberDigits = phoneDigitsFromValue(participant.phoneNumber, true);
  if (phoneNumberDigits) {
    expandPhoneDigits(phoneNumberDigits, false).forEach((phone) => phones.add(phone));
  }

  for (const value of [participant.jid, participant.id]) {
    if (typeof value !== 'string') continue;

    const lid = lidFromValue(value, false);
    if (lid) {
      lids.add(lid);
      continue;
    }

    const digits = phoneDigitsFromValue(value, false);
    if (digits) expandPhoneDigits(digits, false).forEach((phone) => phones.add(phone));
  }
}

export function matchGroupsByParticipant(
  groups: ReadonlyArray<GroupLike | null | undefined>,
  candidates: ParticipantCandidates,
): GroupSummary[] {
  const phones = new Set(candidates.phones);
  const lids = new Set(candidates.lids);

  const groupIdentities = groups.map((group) => {
    const participants = Array.isArray(group?.participants) ? group.participants : [];
    const identities = participants.map((participant) => {
      const participantPhones = new Set<string>();
      const participantLids = new Set<string>();
      collectParticipantIdentities(participant, participantPhones, participantLids);
      return { phones: participantPhones, lids: participantLids };
    });
    return { group, identities };
  });

  // A participant entry may expose both a phone and a LID. Propagate those links across all
  // groups until no new identity is found, so chained identities are matched regardless of order.
  let changed = true;
  while (changed) {
    changed = false;
    for (const { identities } of groupIdentities) {
      for (const identity of identities) {
        const phonesMatch = [...identity.phones].some((phone) => phones.has(phone));
        const lidsMatch = [...identity.lids].some((lid) => lids.has(lid));

        if (phonesMatch) {
          for (const lid of identity.lids) {
            if (!lids.has(lid)) {
              lids.add(lid);
              changed = true;
            }
          }
        }

        if (lidsMatch) {
          for (const phone of identity.phones) {
            if (!phones.has(phone)) {
              phones.add(phone);
              changed = true;
            }
          }
        }
      }
    }
  }

  const matches: GroupSummary[] = [];
  for (const { group, identities } of groupIdentities) {
    if (!group || typeof group.id !== 'string' || !group.id) continue;

    const found = identities.some(
      (identity) =>
        [...identity.phones].some((phone) => phones.has(phone)) || [...identity.lids].some((lid) => lids.has(lid)),
    );

    if (found) {
      matches.push({ id: group.id, subject: typeof group.subject === 'string' ? group.subject : '' });
    }
  }

  return matches;
}
