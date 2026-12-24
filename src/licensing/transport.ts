/* eslint-disable @typescript-eslint/no-unused-vars */
// Self-hosted build: all licensing network calls are disabled.
//
// Upstream sends signed requests (X-Api-Key + HMAC) to the Evolution Foundation
// licensing server from here. In this build every call rejects locally, before
// any socket is opened, so even a stray caller cannot reach that server.

import axios from 'axios';
import { createHmac } from 'crypto';

const DISABLED = 'licensing network calls are disabled in this self-hosted build';

export function signPayload(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export async function postSigned<T = unknown>(_path: string, _payload: unknown, _apiKey: string): Promise<T> {
  throw new Error(DISABLED);
}

export async function postUnsigned<T = unknown>(_path: string, _payload: unknown): Promise<T> {
  throw new Error(DISABLED);
}

export async function getUnsigned<T = unknown>(_path: string): Promise<T> {
  throw new Error(DISABLED);
}

/** True when the licensing server answered and refused the credential (401/403). */
export function isRejectedCredential(err: unknown): boolean {
  const status = axios.isAxiosError(err) ? err.response?.status : undefined;
  return status === 401 || status === 403;
}

export function readErrorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as { message?: string; error?: string } | undefined;
    const msg = data?.message ?? data?.error;
    if (msg) return `${String(msg).toLowerCase()} (HTTP ${err.response?.status ?? 'n/a'})`;
    if (err.response) return `HTTP ${err.response.status}`;
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return 'unknown error';
}
