import axios from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { checkMetaNumber, isNumberWorking } from '@api/integrations/channel/meta/meta-number-status';

const options = { url: 'https://graph.facebook.com', version: 'v20.0', phoneNumberId: '123456789012345', token: 'EAA' };
const answer = (status: number, data: unknown) => vi.spyOn(axios, 'get').mockResolvedValueOnce({ status, data } as any);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('checkMetaNumber', () => {
  it("asks for the number's status with the token", async () => {
    answer(200, { status: 'CONNECTED', id: '123456789012345' });

    expect(await checkMetaNumber(options)).toEqual({ kind: 'status', status: 'CONNECTED' });
    expect(axios.get).toHaveBeenCalledWith(
      'https://graph.facebook.com/v20.0/123456789012345',
      expect.objectContaining({ params: { fields: 'status' }, headers: { Authorization: 'Bearer EAA' } }),
    );
  });

  it('reads a lost access (100/33) and an invalid token (190)', async () => {
    const noAccess = { code: 100, error_subcode: 33, type: 'GraphMethodException', message: 'Unsupported get request' };
    answer(400, { error: noAccess });
    expect(await checkMetaNumber(options)).toEqual({ kind: 'no_access', error: noAccess });

    const expired = { code: 190, type: 'OAuthException', message: 'Error validating access token' };
    answer(400, { error: expired });
    expect(await checkMetaNumber(options)).toEqual({ kind: 'invalid_token', error: expired });
  });

  it('concludes nothing from a rate limit, a server error or no answer', async () => {
    answer(400, { error: { code: 80007, message: 'Rate limit hit' } });
    expect((await checkMetaNumber(options)).kind).toBe('unknown');

    answer(503, {});
    expect((await checkMetaNumber(options)).kind).toBe('unknown');

    vi.spyOn(axios, 'get').mockRejectedValueOnce(new Error('timeout of 15000ms exceeded'));
    expect((await checkMetaNumber(options)).kind).toBe('unknown');
  });

  it('concludes nothing from an answer without a status', async () => {
    answer(200, { id: '123456789012345' });

    expect((await checkMetaNumber(options)).kind).toBe('unknown');
  });
});

describe('isNumberWorking', () => {
  it.each(['CONNECTED', 'FLAGGED', 'RATE_LIMITED', 'RESTRICTED', 'MESSAGING_LIMIT_TIER_1', 'SOMETHING_NEW'])(
    '%s still sends and receives',
    (status) => {
      expect(isNumberWorking({ kind: 'status', status })).toBe(true);
    },
  );

  it.each(['DISCONNECTED', 'PENDING', 'BANNED', 'DELETED', 'MIGRATED'])('%s does not', (status) => {
    expect(isNumberWorking({ kind: 'status', status })).toBe(false);
  });

  it('a lost access or an invalid token does not, and an unknown check says nothing', () => {
    expect(isNumberWorking({ kind: 'no_access', error: { code: 100 } })).toBe(false);
    expect(isNumberWorking({ kind: 'invalid_token', error: { code: 190 } })).toBe(false);
    expect(isNumberWorking({ kind: 'unknown' })).toBeUndefined();
  });
});
