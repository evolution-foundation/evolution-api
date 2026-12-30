import { describe, expect, it } from 'vitest';
import { validate } from 'jsonschema';

import { buildContactVCard, escapeVCardText } from '@utils/vcard';
import { contactMessageSchema } from '@validate/message.schema';

const base = {
  fullName: 'Jane Doe',
  wuid: '15551234567',
  phoneNumber: '+1 555 123 4567',
};

describe('buildContactVCard', () => {
  it('puts a lone fullName in the given-name component of N, not the family name', () => {
    const vcard = buildContactVCard(base);

    expect(vcard).toContain('N:;Jane Doe;;;');
    expect(vcard).toContain('FN:Jane Doe');
    expect(vcard).toContain('item1.TEL;waid=15551234567:+1 555 123 4567');
    expect(vcard.startsWith('BEGIN:VCARD\r\nVERSION:3.0\r\n')).toBe(true);
    expect(vcard.endsWith('END:VCARD')).toBe(true);
    // Content lines are CRLF-delimited (RFC 2426 §2.1); no bare LF.
    expect(vcard.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('builds N from the structured name parts when they are sent', () => {
    const vcard = buildContactVCard({
      ...base,
      fullName: 'Dr. Jane Q. Doe Jr.',
      firstName: 'Jane',
      lastName: 'Doe',
      middleName: 'Q.',
      prefix: 'Dr.',
      suffix: 'Jr.',
    });

    expect(vcard).toContain('N:Doe;Jane;Q.;Dr.;Jr.');
    expect(vcard).toContain('FN:Dr. Jane Q. Doe Jr.');
  });

  it('keeps empty components when only some structured parts are sent', () => {
    const vcard = buildContactVCard({ ...base, lastName: 'Doe' });

    expect(vcard).toContain('N:Doe;;;;');
  });

  it('includes organization, email, url and note when present', () => {
    const vcard = buildContactVCard({
      ...base,
      organization: 'Acme',
      email: 'jane@example.com',
      url: 'https://example.com/jane',
      note: 'Met at the conference',
    });

    expect(vcard).toContain('ORG:Acme;');
    expect(vcard).toContain('EMAIL:jane@example.com');
    expect(vcard).toContain('URL:https://example.com/jane');
    expect(vcard).toContain('NOTE:Met at the conference');
  });

  it('omits optional lines when the fields are absent', () => {
    const vcard = buildContactVCard(base);

    expect(vcard).not.toContain('ORG:');
    expect(vcard).not.toContain('EMAIL:');
    expect(vcard).not.toContain('URL:');
    expect(vcard).not.toContain('NOTE:');
  });

  it('escapes commas, semicolons and backslashes in text values', () => {
    const vcard = buildContactVCard({
      ...base,
      fullName: 'Doe; Jane, PhD',
      organization: 'Acme, Inc.; Sales \\ Support',
    });

    // The escaped separators must not create extra N components.
    expect(vcard).toContain('N:;Doe\\; Jane\\, PhD;;;');
    expect(vcard).toContain('FN:Doe\\; Jane\\, PhD');
    expect(vcard).toContain('ORG:Acme\\, Inc.\\; Sales \\\\ Support;');
  });

  it('does not let a newline inject arbitrary vCard lines', () => {
    const vcard = buildContactVCard({
      ...base,
      fullName: 'Jane\nTEL:+999999999',
      organization: 'Acme\r\nEMAIL:attacker@example.com',
      url: 'https://example.com\nNOTE:injected',
      phoneNumber: '+1 555 123 4567\nNOTE:injected',
    });

    const lines = vcard.split('\r\n');
    expect(lines).not.toContain('TEL:+999999999');
    expect(lines).not.toContain('EMAIL:attacker@example.com');
    expect(lines).not.toContain('NOTE:injected');
    expect(vcard).toContain('FN:Jane\\nTEL:+999999999');
  });
});

describe('escapeVCardText', () => {
  it('escapes backslash first so existing escapes are not double-processed', () => {
    expect(escapeVCardText('a\\;b')).toBe('a\\\\\\;b');
    expect(escapeVCardText('a\r\nb')).toBe('a\\nb');
  });
});

describe('contactMessageSchema', () => {
  it('accepts the structured name parts and note', () => {
    const payload = {
      number: '5511999999999',
      contact: [
        {
          fullName: 'Jane Doe',
          firstName: 'Jane',
          lastName: 'Doe',
          phoneNumber: '+1 555 123 4567',
          note: 'Met at the conference',
        },
      ],
    };

    expect(validate(payload, contactMessageSchema).valid).toBe(true);
  });

  it('still accepts the previous payload shape', () => {
    const payload = {
      number: '5511999999999',
      contact: [{ fullName: 'Jane Doe', phoneNumber: '+1 555 123 4567' }],
    };

    expect(validate(payload, contactMessageSchema).valid).toBe(true);
  });
});
