import { describe, expect, it } from 'vitest';

import { API_URL, CORS_ALLOWED_ORIGIN } from './env';

describe('CORS with a restricted origin', () => {
  it('serves requests without an Origin header, as servers and health checks send them', async () => {
    const res = await fetch(`${API_URL}/`);
    expect(res.status).toBe(200);
  });

  it('allows the configured origin', async () => {
    const res = await fetch(`${API_URL}/`, { headers: { origin: CORS_ALLOWED_ORIGIN } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(CORS_ALLOWED_ORIGIN);
  });

  it('does not let another origin read the response', async () => {
    const res = await fetch(`${API_URL}/`, { headers: { origin: 'https://attacker.example.test' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});
