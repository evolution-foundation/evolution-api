import { describe, expect, it, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({
  lookup: async () => [
    { address: '2606:4700:4700::1111', family: 6 },
    { address: '1.1.1.1', family: 4 },
  ],
}));

import { resolvePublicHost } from '@utils/outboundAddress';

describe('resolvePublicHost on a dual-stack name', () => {
  it('prefers the IPv4 address, which every host can reach', async () => {
    await expect(resolvePublicHost('proxy.example.com')).resolves.toBe('1.1.1.1');
  });
});
