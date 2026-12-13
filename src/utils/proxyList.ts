// Picks a random proxy from a list served as plain text, one `host:port` per line (proxyscrape format).
export function pickProxyUrl(list: string, random: () => number = Math.random): string {
  const proxyUrls = list.split(/\r?\n/).filter(Boolean);
  if (!proxyUrls.length) throw new Error('Proxy list is empty');
  const rand = Math.floor(random() * Math.floor(proxyUrls.length));
  return 'http://' + proxyUrls[rand];
}
