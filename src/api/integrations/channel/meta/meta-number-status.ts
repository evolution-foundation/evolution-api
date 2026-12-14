import axios from 'axios';

/** An error as the Graph API returns it. */
export interface GraphError {
  code?: number;
  error_subcode?: number;
  type?: string;
  message?: string;
  fbtrace_id?: string;
}

/** What a check of a Cloud API phone number concluded. */
export type MetaNumberCheck =
  /** Meta answered with the number's `status`. */
  | { kind: 'status'; status: string }
  /** Meta answered that the app cannot see the number: code 100 subcode 33, code 10 or a 2xx permission code. */
  | { kind: 'no_access'; error: GraphError }
  /** Meta answered that the token is invalid or expired: code 190. */
  | { kind: 'invalid_token'; error: GraphError }
  /** No useful answer (network, time-out, 5xx, rate limit, any other error): nothing can be concluded. */
  | { kind: 'unknown'; error?: GraphError | string };

/**
 * Statuses with which the number cannot send or receive. Anything else, CONNECTED, FLAGGED (low quality),
 * RATE_LIMITED, RESTRICTED (cannot start conversations, can still reply), the messaging limit tiers or a value Meta
 * adds later, still works, so it never marks the instance closed.
 */
const NOT_WORKING = new Set(['DISCONNECTED', 'PENDING', 'BANNED', 'DELETED', 'MIGRATED']);

export function classifyGraphError(error: GraphError | undefined, httpStatus: number): MetaNumberCheck {
  const code = error?.code;
  if (code === 190) {
    return { kind: 'invalid_token', error };
  }
  if ((code === 100 && error?.error_subcode === 33) || code === 10 || (code >= 200 && code <= 299)) {
    return { kind: 'no_access', error };
  }
  return { kind: 'unknown', error: error ?? `Graph ${httpStatus}` };
}

/**
 * Asks Meta for the status of a Cloud API phone number (`GET /<phone-number-id>?fields=status`). Never throws: every
 * failure comes back as a check that concludes nothing.
 */
export async function checkMetaNumber(options: {
  url: string;
  version: string;
  phoneNumberId: string;
  token: string;
  timeoutMs?: number;
}): Promise<MetaNumberCheck> {
  if (!options.phoneNumberId || !options.token) {
    return { kind: 'unknown', error: 'no phone number id or token' };
  }

  try {
    const response = await axios.get(`${options.url}/${options.version}/${options.phoneNumberId}`, {
      params: { fields: 'status' },
      headers: { Authorization: `Bearer ${options.token}` },
      timeout: options.timeoutMs ?? 15_000,
      validateStatus: () => true,
    });

    const error = response.data?.error;
    if (response.status < 400 && !error) {
      const status = typeof response.data?.status === 'string' ? response.data.status.toUpperCase() : '';
      // An answer without a status says nothing about the number: it must not open the instance.
      return status ? { kind: 'status', status } : { kind: 'unknown', error: 'Meta answered without a status' };
    }

    return classifyGraphError(error, response.status);
  } catch (error) {
    return { kind: 'unknown', error: error?.message ?? String(error) };
  }
}

/** Whether the number can send and receive according to a check, or `undefined` when the check concluded nothing. */
export function isNumberWorking(check: MetaNumberCheck): boolean | undefined {
  switch (check.kind) {
    case 'status':
      return !NOT_WORKING.has(check.status);
    case 'no_access':
    case 'invalid_token':
      return false;
    default:
      return undefined;
  }
}
