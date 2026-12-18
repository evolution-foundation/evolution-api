import { describe, expect, it } from 'vitest';

import { pickProxyUrl } from '@utils/proxyList';

describe('pickProxyUrl', () => {
  const list = '10.0.0.1:8080\r\n10.0.0.2:3128\r\n';

  it('picks one of the listed proxies', () => {
    expect(pickProxyUrl(list, () => 0)).toBe('http://10.0.0.1:8080');
  });

  it('ignores the empty line left by the trailing line break', () => {
    expect(pickProxyUrl(list, () => 0.99)).toBe('http://10.0.0.2:3128');
  });

  it('ignores blank lines in the middle of the list', () => {
    expect(pickProxyUrl('10.0.0.1:8080\r\n\r\n10.0.0.2:3128', () => 0.5)).toBe('http://10.0.0.2:3128');
  });

  it('accepts a list with LF line breaks', () => {
    expect(pickProxyUrl('10.0.0.1:8080\n10.0.0.2:3128\n', () => 0.99)).toBe('http://10.0.0.2:3128');
  });

  it('refuses a list without any proxy instead of building http://undefined', () => {
    expect(() => pickProxyUrl('\r\n\r\n', () => 0)).toThrow('empty');
    expect(() => pickProxyUrl('', () => 0)).toThrow('empty');
  });
});
