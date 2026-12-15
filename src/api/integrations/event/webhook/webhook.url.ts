import type { JSONSchema7 } from 'json-schema';
import { Validator } from 'jsonschema';

// Surrounding whitespace is allowed: the controller stores the url trimmed.
export const WEBHOOK_HTTP_URL_PATTERN = '^\\s*[hH][tT][tT][pP][sS]?://[^\\s/?#]+\\S*\\s*(?![\\s\\S])';

const webhookUrlPattern = new RegExp(WEBHOOK_HTTP_URL_PATTERN);

function isWebhookUrl(url: unknown): boolean {
  return typeof url === 'string' && webhookUrlPattern.test(url) && URL.canParse(url.trim());
}

Validator.prototype.customFormats['webhook-url'] = isWebhookUrl;

export const webhookUrlSchema: JSONSchema7 = {
  type: 'string',
  format: 'webhook-url',
  pattern: WEBHOOK_HTTP_URL_PATTERN,
  description: 'The "url" must be a valid http or https URL',
};

// A disabled webhook and an empty url are stored as they came, as before this check existed.
export function persistedWebhookUrl(url: string | undefined, enabled: boolean | undefined): string | undefined {
  if (!enabled || typeof url !== 'string' || !url.trim()) {
    return url;
  }

  const trimmedUrl = url.trim();
  if (!isWebhookUrl(trimmedUrl)) {
    throw {
      status: 400,
      error: 'Bad Request',
      message: ['The "url" must be a valid http or https URL'],
    };
  }

  return trimmedUrl.replace(/^https?:/i, (scheme) => scheme.toLowerCase());
}
