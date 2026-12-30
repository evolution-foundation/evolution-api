export interface VCardContact {
  fullName: string;
  firstName?: string;
  lastName?: string;
  middleName?: string;
  prefix?: string;
  suffix?: string;
  organization?: string;
  email?: string;
  url?: string;
  note?: string;
  wuid: string;
  phoneNumber: string;
}

/**
 * Escape a vCard text value (RFC 6350 §3.4, also used by vCard 3.0):
 * backslash, comma and semicolon are escaped and newlines become the
 * literal sequence `\n`, so a value can never inject extra vCard lines
 * or extra components into a structured value such as `N`.
 */
export function escapeVCardText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

/** Remove CR/LF so a value stays on a single vCard line. */
export function stripVCardLineBreaks(value: string): string {
  return value.replace(/[\r\n]/g, '');
}

/**
 * Build the vCard sent with a WhatsApp contact message.
 *
 * `N` is the structured name `Family;Given;Additional;Prefixes;Suffixes`
 * (RFC 2426 §3.1.2). Putting the whole display name in it without any
 * `;` makes it the family name only, so iOS/Android show an empty first
 * name when the recipient saves the contact. When the caller only sends
 * `fullName`, it goes in the given-name component instead.
 */
export function buildContactVCard(contact: VCardContact): string {
  const hasStructuredName = [
    contact.firstName,
    contact.lastName,
    contact.middleName,
    contact.prefix,
    contact.suffix,
  ].some((part) => part !== undefined && part !== '');

  const structuredName = hasStructuredName
    ? [contact.lastName, contact.firstName, contact.middleName, contact.prefix, contact.suffix]
        .map((part) => escapeVCardText(part ?? ''))
        .join(';')
    : `;${escapeVCardText(contact.fullName)};;;`;

  const lines = ['BEGIN:VCARD', 'VERSION:3.0', `N:${structuredName}`, `FN:${escapeVCardText(contact.fullName)}`];

  if (contact.organization) {
    lines.push(`ORG:${escapeVCardText(contact.organization)};`);
  }

  if (contact.email) {
    lines.push(`EMAIL:${escapeVCardText(contact.email)}`);
  }

  if (contact.url) {
    // URL is a URI value, not text: keep `;`/`,` intact, but a newline
    // would still inject arbitrary vCard lines.
    lines.push(`URL:${stripVCardLineBreaks(contact.url)}`);
  }

  if (contact.note) {
    lines.push(`NOTE:${escapeVCardText(contact.note)}`);
  }

  lines.push(
    `item1.TEL;waid=${stripVCardLineBreaks(contact.wuid)}:${stripVCardLineBreaks(contact.phoneNumber)}`,
    'item1.X-ABLabel:Celular',
    'END:VCARD',
  );

  // vCard content lines are delimited by CRLF (RFC 2426 §2.1); strict
  // parsers reject or misparse cards separated by bare LF.
  return lines.join('\r\n');
}
