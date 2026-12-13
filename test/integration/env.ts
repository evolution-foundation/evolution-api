// Shared between the global setup (which boots the API) and the tests (which call it).
export const API_PORT = Number(process.env.EVOLU8_API_PORT ?? 38080);
export const API_URL = `http://127.0.0.1:${API_PORT}`;
export const GLOBAL_API_KEY = 'evolu8-integration-global-key';
// Stored in RuntimeConfig so the licensing gate activates locally, without a remote licensing server.
export const LICENSE_API_KEY = 'evolu8-integration-license-key';
export const DATABASE_URI =
  process.env.DATABASE_CONNECTION_URI ?? 'postgresql://evo:evo@localhost:55432/evolution?schema=public';
export const REDIS_URI = process.env.CACHE_REDIS_URI ?? 'redis://localhost:56379';
export const CORS_ALLOWED_ORIGIN = 'https://manager.example.test';
