/**
 * The text of a WhatsApp template as the recipient reads it, from Meta's template definition (`components` of
 * `GET /<waba-id>/message_templates`) and the components sent with the message: a text header in bold, the body and
 * the footer with their variables filled in (positional `{{1}}` and named `{{name}}`), a placeholder for a media
 * header, and the buttons, one per line. It is written in WhatsApp's format (`*bold*`, `_italic_`).
 *
 * Returns `undefined` without a definition, so the caller can fall back to something else.
 */
export function renderTemplateText(definition: any, sentComponents: any[] | undefined): string | undefined {
  if (!definition || !Array.isArray(definition.components)) {
    return undefined;
  }

  const sent = (type: string) =>
    (Array.isArray(sentComponents) ? sentComponents : []).find(
      (c: any) => String(c?.type ?? '').toLowerCase() === type,
    );

  const valueOf = (parameter: any): string | undefined => {
    const value = parameter?.text ?? parameter?.currency?.fallback_value ?? parameter?.date_time?.fallback_value;
    return value === undefined || value === null ? undefined : String(value);
  };

  const fill = (text: string, component: any): string => {
    const parameters: any[] = Array.isArray(component?.parameters) ? component.parameters : [];
    return String(text).replace(/\{\{\s*(\w+)\s*\}\}/g, (placeholder, name) => {
      const parameter = /^\d+$/.test(name)
        ? parameters[Number(name) - 1]
        : parameters.find((p: any) => p?.parameter_name === name);
      return valueOf(parameter) ?? placeholder;
    });
  };

  const mediaHeaders: Record<string, string> = {
    IMAGE: '[image]',
    VIDEO: '[video]',
    DOCUMENT: '[document]',
    LOCATION: '[location]',
  };
  const buttonIcons: Record<string, string> = { URL: '🔗', PHONE_NUMBER: '📞', COPY_CODE: '📋' };

  const blocks: string[] = [];
  let buttons: string[] = [];

  for (const part of definition.components) {
    const type = String(part?.type ?? '').toUpperCase();

    if (type === 'HEADER') {
      const format = String(part.format ?? 'TEXT').toUpperCase();
      if (format === 'TEXT' && part.text) {
        blocks.push(`*${fill(part.text, sent('header')).trim()}*`);
      } else if (mediaHeaders[format]) {
        blocks.push(mediaHeaders[format]);
      }
    } else if (type === 'BODY' && part.text) {
      blocks.push(fill(part.text, sent('body')));
    } else if (type === 'FOOTER' && part.text) {
      blocks.push(`_${fill(part.text, sent('footer')).trim()}_`);
    } else if (type === 'BUTTONS' && Array.isArray(part.buttons)) {
      buttons = part.buttons
        .filter((button: any) => button?.text)
        .map((button: any) => `${buttonIcons[String(button.type ?? '').toUpperCase()] ?? '↩'} ${button.text}`);
    }
  }

  if (!blocks.length) {
    return undefined;
  }
  if (buttons.length) {
    blocks.push(buttons.join('\n'));
  }

  return blocks.join('\n\n');
}
