import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

import i18next from '@utils/i18n';

const translationsPath = join(__dirname, '../../src/utils/translations');
const keysOf = (language: string) =>
  Object.keys(JSON.parse(readFileSync(join(translationsPath, `${language}.json`), 'utf8'))).sort();

describe('i18n', () => {
  it('translates the Chatwoot inbox messages to Italian', () => {
    const t = i18next.getFixedT('it');

    expect(t('qrgeneratedsuccesfully')).toBe('QRCode generato con successo!');
    expect(t('cw.inbox.notFound', { inboxName: 'vendite' })).toBe('⚠️ Istanza vendite non trovata.');
  });

  it('loads every translation file with the same keys as English', () => {
    const languages = readdirSync(translationsPath)
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.replace(/\.json$/, ''));

    for (const language of languages) {
      expect(i18next.hasResourceBundle(language, 'translation'), language).toBe(true);
      expect(keysOf(language), language).toEqual(keysOf('en'));
    }
  });
});
