import type { AxiosRequestConfig } from 'axios';
import type { WAVersion } from 'baileys';

import type { CacheService } from '../api/services/cache.service';

type VersionCache = Pick<CacheService, 'get' | 'set' | 'hGet' | 'hSet'>;
type VersionSource = 'cache' | 'sw' | 'fallback' | 'last_good' | 'pin' | 'embedded';

type VersionResult = {
  version: WAVersion;
  isLatest: boolean;
  isManual?: boolean;
  error?: unknown;
  source: VersionSource;
};

type ResolverOptions = {
  fetchSw: (options: AxiosRequestConfig<{}>) => Promise<unknown>;
  fetchFallback: () => Promise<{ version: unknown; isLatest: boolean }>;
  getCache: () => VersionCache;
  embeddedVersion: WAVersion;
  manualVersion?: string;
  negativeTtlSeconds?: number;
  now?: () => number;
  logger: { info: (message: string) => void };
};

const CACHE_KEY = 'whatsapp_web_version';
const FALLBACK_CACHE_KEY = 'baileys_fallback_version';
const RETAINED_CACHE_KEY = 'whatsapp_web_last_good';
const CACHE_TTL_SECONDS = 3600;

function isVersion(version: unknown): version is WAVersion {
  return (
    Array.isArray(version) && version.length === 3 && version.every((part) => Number.isSafeInteger(part) && part >= 0)
  );
}

export function createWaWebVersionResolver({
  fetchSw,
  fetchFallback,
  getCache,
  embeddedVersion,
  manualVersion,
  negativeTtlSeconds = 0,
  now = Date.now,
  logger,
}: ResolverOptions) {
  const pin = manualVersion?.split('.').map(Number);
  let lastGood: WAVersion | undefined;
  let negative: { retryAt: number; result: VersionResult } | undefined;
  let inFlight: Promise<VersionResult> | undefined;
  let lastLogged: string | undefined;

  async function remember(cache: VersionCache, version: WAVersion) {
    lastGood = version;
    // Keep the last good version after the separate freshness entry expires.
    await cache.hSet(RETAINED_CACHE_KEY, 'version', version);
  }

  async function resolveFallback(cache: VersionCache, error: unknown): Promise<VersionResult> {
    const cached = await cache.get(FALLBACK_CACHE_KEY);
    if (isVersion(cached?.version)) {
      const version = cached.version;
      // Older entries lack the marker and used the bundled version on request failure.
      const isEmbedded = cached.isEmbedded ?? version.every((part, index) => part === embeddedVersion[index]);
      if (!isEmbedded) {
        return { version, isLatest: false, error: cached.error, source: 'cache' };
      }
      return useLastGood(cache, version, cached.error);
    }

    const { version: fetchedVersion, isLatest } = await fetchFallback();
    const validVersion = isVersion(fetchedVersion);
    const version = validVersion ? fetchedVersion : embeddedVersion;
    const isEmbedded = !isLatest || !validVersion;
    const entry = { version, isLatest: false, error, isEmbedded };
    await cache.set(FALLBACK_CACHE_KEY, entry, CACHE_TTL_SECONDS);

    if (!isEmbedded) {
      await remember(cache, version);
      return { version, isLatest: false, error, source: 'fallback' };
    }

    return useLastGood(cache, version, error);
  }

  async function useLastGood(cache: VersionCache, version: WAVersion, error: unknown): Promise<VersionResult> {
    const retained = lastGood ?? (await cache.hGet(RETAINED_CACHE_KEY, 'version'));
    if (isVersion(retained)) {
      return { version: retained, isLatest: false, error, source: 'last_good' };
    }

    return { version, isLatest: false, error, source: 'embedded' };
  }

  async function refresh(options: AxiosRequestConfig<{}>, cache: VersionCache): Promise<VersionResult> {
    const cached = await cache.get(CACHE_KEY);
    if (cached?.isLatest === true && isVersion(cached.version)) {
      lastGood = cached.version;
      return { version: lastGood, isLatest: true, source: 'cache' };
    }

    if (negative && now() < negative.retryAt) {
      return negative.result;
    }

    let error: unknown = { message: 'Could not find client revision in the fetched content' };
    let version: number[] | undefined;
    try {
      const data = await fetchSw(options);
      const match = typeof data === 'string' && data.match(/\\?"client_revision\\?":\s*(\d+)/);
      version = match ? [2, 3000, Number(match[1])] : undefined;
    } catch (fetchError) {
      error = fetchError;
    }

    if (isVersion(version) && version[2] > 0) {
      negative = undefined;
      await remember(cache, version);
      await cache.set(CACHE_KEY, { version, isLatest: true }, CACHE_TTL_SECONDS);
      return { version, isLatest: true, source: 'sw' };
    }

    const result = await resolveFallback(cache, error);
    if (negativeTtlSeconds > 0) {
      negative = {
        retryAt: now() + negativeTtlSeconds * 1000,
        result: result.source === 'fallback' ? { ...result, source: 'cache' } : result,
      };
    }
    return result;
  }

  return async (options: AxiosRequestConfig<{}>, cache?: VersionCache): Promise<VersionResult> => {
    let result: VersionResult;
    if (pin?.length === 3 && !pin.some(isNaN)) {
      result = { version: pin as WAVersion, isLatest: false, isManual: true, source: 'pin' };
    } else {
      inFlight ??= refresh(options, cache ?? getCache()).finally(() => {
        inFlight = undefined;
      });
      result = await inFlight;
    }

    // GET / resolves the version on every request; log only what changed.
    const line = `Web version: ${result.version.join('.')} (source=${result.source})`;
    if (line !== lastLogged) {
      lastLogged = line;
      logger.info(line);
    }
    return result;
  };
}
