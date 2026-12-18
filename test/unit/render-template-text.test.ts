import { describe, expect, it } from 'vitest';

import { renderTemplateText } from '@utils/renderTemplateText';

const reminder = {
  name: 'appointment_reminder',
  language: 'en_US',
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Reminder for {{1}}' },
    { type: 'BODY', text: 'Hi {{1}}, your appointment is on {{2}}.' },
    { type: 'FOOTER', text: 'Reply STOP to opt out' },
    {
      type: 'BUTTONS',
      buttons: [
        { type: 'QUICK_REPLY', text: 'Confirm' },
        { type: 'URL', text: 'Directions', url: 'https://example.com/{{1}}' },
        { type: 'PHONE_NUMBER', text: 'Call us' },
      ],
    },
  ],
};

describe('renderTemplateText', () => {
  it('fills positional variables of the header and the body, and lists the buttons', () => {
    const text = renderTemplateText(reminder, [
      { type: 'header', parameters: [{ type: 'text', text: 'Maria' }] },
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Maria' },
          { type: 'text', text: 'Friday 10:00' },
        ],
      },
    ]);

    expect(text).toBe(
      '*Reminder for Maria*\n\nHi Maria, your appointment is on Friday 10:00.\n\n_Reply STOP to opt out_\n\n' +
        '↩ Confirm\n🔗 Directions\n📞 Call us',
    );
  });

  it('fills named variables', () => {
    const definition = { components: [{ type: 'BODY', text: 'Hello {{first_name}}, total {{amount}}' }] };

    const text = renderTemplateText(definition, [
      {
        type: 'body',
        parameters: [
          { type: 'text', parameter_name: 'first_name', text: 'Ana' },
          { type: 'currency', parameter_name: 'amount', currency: { fallback_value: '$10.00' } },
        ],
      },
    ]);

    expect(text).toBe('Hello Ana, total $10.00');
  });

  it('fills the variables of the footer', () => {
    const definition = {
      components: [
        { type: 'BODY', text: 'Your order is ready' },
        { type: 'FOOTER', text: 'Order {{1}}' },
      ],
    };

    const text = renderTemplateText(definition, [{ type: 'footer', parameters: [{ type: 'text', text: 'A-12' }] }]);

    expect(text).toBe('Your order is ready\n\n_Order A-12_');
  });

  it('keeps a placeholder that was not sent, and marks a media header', () => {
    const definition = {
      components: [
        { type: 'HEADER', format: 'IMAGE' },
        { type: 'BODY', text: 'Hi {{1}}' },
      ],
    };

    expect(renderTemplateText(definition, undefined)).toBe('[image]\n\nHi {{1}}');
  });

  it('gives nothing without a definition', () => {
    expect(renderTemplateText(undefined, [])).toBeUndefined();
    expect(renderTemplateText({ components: [] }, [])).toBeUndefined();
  });
});
