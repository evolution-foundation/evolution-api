import { lookup as lookupCallback, type LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { Agent as HttpAgent, type ClientRequestArgs } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import type { Duplex } from 'node:stream';

import { configService, type Outbound } from '@config/env.config';
import { BadRequestException } from '@exceptions';

const internalRanges = new BlockList();

const ipv4Ranges: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const ipv6Ranges: Array<[string, number]> = [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
];

for (const [network, prefix] of ipv4Ranges) internalRanges.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of ipv6Ranges) internalRanges.addSubnet(network, prefix, 'ipv6');

export class InternalAddressError extends Error {
  constructor(host: string) {
    super(`The host "${host}" points to a private or internal network address`);
    this.name = 'InternalAddressError';
  }
}

function allowsInternalNetwork(): boolean {
  return configService.get<Outbound>('OUTBOUND')?.ALLOW_PRIVATE_NETWORK === true;
}

function bareHost(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

export function isInternalAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return internalRanges.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

export async function resolvePublicHost(host: string): Promise<string> {
  const target = bareHost(host?.trim() ?? '');
  if (allowsInternalNetwork()) return target;

  if (isIP(target)) {
    if (isInternalAddress(target)) throw new BadRequestException(new InternalAddressError(target).message);
    return target;
  }

  let addresses: LookupAddress[];
  try {
    addresses = await lookup(target, { all: true, verbatim: true });
  } catch {
    throw new BadRequestException(`The host "${target}" could not be resolved`);
  }

  if (addresses.length === 0 || addresses.some(({ address }) => isInternalAddress(address))) {
    throw new BadRequestException(new InternalAddressError(target).message);
  }

  return (addresses.find(({ family }) => family === 4) ?? addresses[0]).address;
}

export async function assertPublicUrl(value: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequestException('The url is not valid');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException('Only http and https urls are accepted');
  }

  await resolvePublicHost(url.hostname);
}

export async function assertPublicMediaUrl(media: unknown): Promise<void> {
  if (typeof media === 'string' && /^https?:\/\//i.test(media.trim())) await assertPublicUrl(media.trim());
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookupCallback(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, '', 0);

    const internal = addresses.find(({ address }) => isInternalAddress(address));
    if (internal) return callback(new InternalAddressError(hostname), '', 0);

    if (options.all) return (callback as unknown as (err: null, all: LookupAddress[]) => void)(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
};

type ConnectionCallback = (error: Error | null, socket: Duplex) => void;

function rejectInternalLiteral(options: ClientRequestArgs, callback: ConnectionCallback): boolean {
  const host = bareHost(String(options.host ?? options.hostname ?? ''));
  if (!isInternalAddress(host)) return false;
  process.nextTick(callback, new InternalAddressError(host));
  return true;
}

class PublicHttpAgent extends HttpAgent {
  override createConnection(options: ClientRequestArgs, callback: ConnectionCallback): Duplex | null | undefined {
    if (rejectInternalLiteral(options, callback)) return undefined;
    return super.createConnection({ ...options, lookup: publicLookup }, callback);
  }
}

class PublicHttpsAgent extends HttpsAgent {
  override createConnection(options: ClientRequestArgs, callback: ConnectionCallback): Duplex | null | undefined {
    if (rejectInternalLiteral(options, callback)) return undefined;
    return super.createConnection({ ...options, lookup: publicLookup }, callback);
  }
}

const publicAgents = { httpAgent: new PublicHttpAgent(), httpsAgent: new PublicHttpsAgent() };

export function publicHttpAgents(): { httpAgent?: HttpAgent; httpsAgent?: HttpsAgent } {
  return allowsInternalNetwork() ? {} : publicAgents;
}
