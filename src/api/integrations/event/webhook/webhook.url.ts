import type { JSONSchema7 } from 'json-schema';
import { Validator } from 'jsonschema';

// The host must follow `://` directly: the URL parser alone would read `https:///hook` as host `hook`.
const httpSchemeAndHost = /^https?:\/\/[^\s/?#]/i;

// Surrounding whitespace is allowed: the controller stores the url trimmed.
// Checked without a backtracking pattern, so a long url cannot stall the event loop.
function isWebhookUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const trimmedUrl = url.trim();
  return httpSchemeAndHost.test(trimmedUrl) && !/\s/.test(trimmedUrl) && URL.canParse(trimmedUrl);
}

Validator.prototype.customFormats['webhook-url'] = isWebhookUrl;

export const webhookUrlSchema: JSONSchema7 = {
  type: 'string',
  format: 'webhook-url',
  description: 'The "url" must be a valid http or https URL',
};

// A disabled webhook or an empty url is stored as received.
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
