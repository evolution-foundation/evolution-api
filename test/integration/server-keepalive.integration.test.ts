import { request } from 'node:http';
import { describe, expect, it } from 'vitest';

import { API_URL } from './env';

describe('HTTP keep-alive', () => {
  it('announces an idle timeout above the 90 s of pooled clients', async () => {
    const header = await new Promise<string | undefined>((resolve, reject) => {
      const req = request(`${API_URL}/`, { agent: false, headers: { connection: 'keep-alive' } }, (res) => {
        res.resume();
        resolve(res.headers['keep-alive']);
      });
      req.on('error', reject);
      req.end();
    });

    expect(header).toBe('timeout=95');
  });
});
