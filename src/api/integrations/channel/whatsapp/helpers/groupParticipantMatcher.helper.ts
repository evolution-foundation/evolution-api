export interface GroupParticipantEntry {
  id?: string | null;
  jid?: string | null;
  lid?: string | null;
  phoneNumber?: string | null;
}

export interface GroupMetadataLike {
  id: string;
  subject?: string | null;
  participants?: GroupParticipantEntry[] | null;
}

export interface GroupSummary {
  id: string;
  subject: string;
}

export interface LidMappingResolver {
  getPNForLID?(lid: string): Promise<string | null | undefined>;
  getLIDForPN?(pn: string): Promise<string | null | undefined>;
}

export type ParticipantTarget =
  | { kind: 'lid'; lidUser: string; lidJid: string }
  | { kind: 'phone'; digits: string; variants: string[] };

const LID_USER_RE = /^\d{5,25}$/;
const PHONE_DIGITS_RE = /^\d{7,17}$/;
const FORMATTED_PHONE_RE = /^\+?[\d\s().-]+$/;

function stripDeviceSuffix(userPart: string): string {
  const colonIdx = userPart.indexOf(':');
  return colonIdx === -1 ? userPart : userPart.slice(0, colonIdx);
}

/**
 * Expands Brazilian mobile phone numbers between 12-digit (without 9th digit)
 * and 13-digit (with 9th digit) forms so matching works regardless of which
 * format WhatsApp stores for the contact.
 */
export function expandPhoneDigitVariants(digits: string): string[] {
  const variants = new Set<string>([digits]);
  if (digits.startsWith('55')) {
    if (digits.length === 13 && digits[4] === '9') {
      // 55 + DD + 9 + 8 digits -> also try 12-digit without 9
      variants.add(`${digits.slice(0, 4)}${digits.slice(5)}`);
    } else if (digits.length === 12) {
      const firstSubscriberDigit = Number.parseInt(digits[4] ?? '', 10);
      if (firstSubscriberDigit >= 6 && firstSubscriberDigit <= 9) {
        // 55 + DD + 8 mobile digits -> also try 13-digit with 9
        variants.add(`${digits.slice(0, 4)}9${digits.slice(4)}`);
      }
    }
  }
  return Array.from(variants);
}

/**
 * Parses and validates a `participant` query parameter (either a phone number /
 * `@s.whatsapp.net` JID or a `@lid` JID). Returns `null` for empty or malformed
 * values (such as group JIDs `@g.us` or non-numeric strings).
 */
export function parseParticipantQuery(raw: string): ParticipantTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  const atIndex = lower.indexOf('@');

  if (atIndex !== -1) {
    const domain = lower.slice(atIndex + 1);
    const userPart = stripDeviceSuffix(trimmed.slice(0, atIndex));

    if (domain === 'lid') {
      if (!LID_USER_RE.test(userPart)) return null;
      return { kind: 'lid', lidUser: userPart, lidJid: `${userPart}@lid` };
    }

    if (domain === 's.whatsapp.net') {
      if (!PHONE_DIGITS_RE.test(userPart)) return null;
      return { kind: 'phone', digits: userPart, variants: expandPhoneDigitVariants(userPart) };
    }

    // Reject @g.us, @newsletter, @broadcast, or unknown domains
    return null;
  }

  if (!FORMATTED_PHONE_RE.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, '');
  if (!PHONE_DIGITS_RE.test(digits)) return null;

  return { kind: 'phone', digits, variants: expandPhoneDigitVariants(digits) };
}

function extractLidUser(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (!lower.endsWith('@lid')) return null;
  const userPart = stripDeviceSuffix(trimmed.slice(0, lower.lastIndexOf('@lid')));
  return LID_USER_RE.test(userPart) ? userPart : null;
}

function extractPhoneDigits(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  // Never treat a LID JID as phone digits
  if (lower.endsWith('@lid')) return null;
  const atIndex = lower.indexOf('@');
  if (atIndex !== -1) {
    const domain = lower.slice(atIndex + 1);
    if (domain !== 's.whatsapp.net') return null;
    const userPart = stripDeviceSuffix(trimmed.slice(0, atIndex));
    return PHONE_DIGITS_RE.test(userPart) ? userPart : null;
  }
  const digits = trimmed.replace(/\D/g, '');
  return PHONE_DIGITS_RE.test(digits) ? digits : null;
}

function extractParticipantIdentities(participant: GroupParticipantEntry): {
  phones: string[];
  lids: string[];
} {
  const phones = new Set<string>();
  const lids = new Set<string>();

  const addLid = (raw: string | null | undefined, allowBare: boolean) => {
    if (!raw) return;
    const lidFromJid = extractLidUser(raw);
    if (lidFromJid) {
      lids.add(lidFromJid);
      return;
    }
    if (allowBare) {
      const bare = stripDeviceSuffix(raw.trim());
      if (LID_USER_RE.test(bare)) {
        lids.add(bare);
      }
    }
  };

  const addPhone = (raw: string | null | undefined) => {
    const digits = extractPhoneDigits(raw);
    if (digits) {
      for (const variant of expandPhoneDigitVariants(digits)) {
        phones.add(variant);
      }
    }
  };

  // Explicit `lid` field is always a LID; explicit `phoneNumber` is always a phone
  addLid(participant.lid, true);
  addPhone(participant.phoneNumber);

  // `jid` and `id` may be either `@lid` or `@s.whatsapp.net` — classify strictly by domain
  for (const field of [participant.jid, participant.id]) {
    if (!field) continue;
    if (field.toLowerCase().includes('@lid')) {
      addLid(field, false);
    } else {
      addPhone(field);
    }
  }

  return { phones: Array.from(phones), lids: Array.from(lids) };
}

/**
 * Resolves the target participant's known phone variants and LIDs (via
 * `signalRepository.lidMapping` plus cross-group participant metadata fallback)
 * and returns `{ id, subject }` for every participating group that contains the
 * participant. Phone digits are never compared against LID digits.
 */
export async function filterGroupsByParticipant(
  groups: ReadonlyArray<GroupMetadataLike | null | undefined>,
  target: ParticipantTarget,
  lidMapping?: LidMappingResolver | null,
): Promise<GroupSummary[]> {
  const targetPhones = new Set<string>();
  const targetLids = new Set<string>();

  if (target.kind === 'lid') {
    targetLids.add(target.lidUser);
    if (lidMapping?.getPNForLID) {
      try {
        const pn = await lidMapping.getPNForLID(target.lidJid);
        const pnDigits = extractPhoneDigits(pn);
        if (pnDigits) {
          for (const variant of expandPhoneDigitVariants(pnDigits)) {
            targetPhones.add(variant);
          }
        }
      } catch {
        // Fallback cleanly to group metadata when lidMapping fails
      }
    }
  } else {
    for (const variant of target.variants) {
      targetPhones.add(variant);
    }
    if (lidMapping?.getLIDForPN) {
      for (const variant of target.variants) {
        try {
          const lid = await lidMapping.getLIDForPN(`${variant}@s.whatsapp.net`);
          const lidUser = extractLidUser(lid);
          if (lidUser) {
            targetLids.add(lidUser);
          }
        } catch {
          // Fallback cleanly to group metadata when lidMapping fails
        }
      }
    }
  }

  // Pass 1: enrich phone <-> LID correlation until fixed point so multi-link chains
  // across groups propagate regardless of group iteration order.
  let changed = true;
  while (changed) {
    changed = false;
    for (const group of groups) {
      if (!group?.participants) continue;
      for (const participant of group.participants) {
        const { phones, lids } = extractParticipantIdentities(participant);
        const phoneMatches = phones.some((p) => targetPhones.has(p));
        const lidMatches = lids.some((l) => targetLids.has(l));
        if (phoneMatches) {
          for (const l of lids) {
            if (!targetLids.has(l)) {
              targetLids.add(l);
              changed = true;
            }
          }
        }
        if (lidMatches) {
          for (const p of phones) {
            if (!targetPhones.has(p)) {
              targetPhones.add(p);
              changed = true;
            }
          }
        }
      }
    }
  }

  // Pass 2: collect matching groups returning only `id` and `subject`
  const matches: GroupSummary[] = [];
  for (const group of groups) {
    if (!group?.id || !group.participants) continue;
    const found = group.participants.some((participant) => {
      const { phones, lids } = extractParticipantIdentities(participant);
      return phones.some((p) => targetPhones.has(p)) || lids.some((l) => targetLids.has(l));
    });
    if (found) {
      matches.push({ id: group.id, subject: group.subject ?? '' });
    }
  }

  return matches;
}
