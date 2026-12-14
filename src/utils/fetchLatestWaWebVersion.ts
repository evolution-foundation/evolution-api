import axios from 'axios';
import { DEFAULT_CONNECTION_CONFIG, fetchLatestBaileysVersion } from 'baileys';

import { CacheService } from '../api/services/cache.service';
import { CacheEngine } from '../cache/cacheengine';
import { Baileys, configService } from '../config/env.config';
import { Logger } from '../config/logger.config';
import { createWaWebVersionResolver } from './waWebVersionResolver';

const MODULE_NAME = 'whatsapp-version';
const baileysConfig = configService.get<Baileys>('BAILEYS');

export const fetchLatestWaWebVersion = createWaWebVersionResolver({
  async fetchSw(options) {
    const { data } = await axios.get('https://web.whatsapp.com/sw.js', { ...options, responseType: 'json' });
    return data;
  },
  fetchFallback: fetchLatestBaileysVersion,
  getCache: () => new CacheService(new CacheEngine(configService, MODULE_NAME).getEngine()),
  embeddedVersion: DEFAULT_CONNECTION_CONFIG.version,
  manualVersion: baileysConfig.VERSION,
  negativeTtlSeconds: baileysConfig.VERSION_NEGATIVE_TTL_SECONDS,
  logger: new Logger(MODULE_NAME),
});
