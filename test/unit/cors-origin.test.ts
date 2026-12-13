import { describe, expect, it } from 'vitest';

import { isCorsOriginAllowed } from '@utils/corsOrigin';

describe('isCorsOriginAllowed', () => {
  const allowed = ['https://manager.example.test'];

  it('allows a request without Origin, which no cross-site browser read sends', () => {
    expect(isCorsOriginAllowed(allowed, undefined)).toBe(true);
  });

  it('allows the configured origins and refuses the others', () => {
    expect(isCorsOriginAllowed(allowed, 'https://manager.example.test')).toBe(true);
    expect(isCorsOriginAllowed(allowed, 'https://attacker.example.test')).toBe(false);
  });

  it('allows every origin with *', () => {
    expect(isCorsOriginAllowed(['*'], 'https://attacker.example.test')).toBe(true);
  });
});
