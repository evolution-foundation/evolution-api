import { ChildProcess, execSync, spawn } from 'child_process';
import { Client } from 'pg';

import {
  API_PORT,
  API_URL,
  CORS_ALLOWED_ORIGIN,
  DATABASE_URI,
  GLOBAL_API_KEY,
  LICENSE_API_KEY,
  REDIS_URI,
} from './env';

const ROOT = process.cwd();

function apiEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: 'DEV',
    DATABASE_PROVIDER: 'postgresql',
    DATABASE_CONNECTION_URI: DATABASE_URI,
    DATABASE_SAVE_DATA_INSTANCE: 'true',
    DATABASE_SAVE_DATA_NEW_MESSAGE: 'true',
    CACHE_REDIS_ENABLED: 'true',
    CACHE_REDIS_URI: REDIS_URI,
    CACHE_REDIS_SAVE_INSTANCES: 'true',
    CACHE_LOCAL_ENABLED: 'false',
    AUTHENTICATION_API_KEY: GLOBAL_API_KEY,
    AUTHENTICATION_EXPOSE_IN_FETCH_INSTANCES: 'true',
    SERVER_TYPE: 'http',
    SERVER_PORT: String(API_PORT),
    SERVER_URL: API_URL,
    TELEMETRY_ENABLED: 'false',
    CHATWOOT_ENABLED: 'false',
    LOG_LEVEL: 'ERROR,WARN',
    LOG_BAILEYS: 'silent',
    WEBSOCKET_ENABLED: 'false',
    // A restricted origin, as production deployments set it; requests from Node carry no Origin header.
    CORS_ORIGIN: CORS_ALLOWED_ORIGIN,
  };
}

async function waitForHttp(url: string, child: ChildProcess, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`API exited early with code ${child.exitCode}`);
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`API did not answer ${url} in ${timeoutMs}ms: ${String(lastError)}`);
}

export default async function setup() {
  const env = apiEnv();

  execSync('npm run db:deploy', { cwd: ROOT, env, stdio: 'inherit' });

  const db = new Client({ connectionString: DATABASE_URI });
  await db.connect();
  try {
    await db.query(
      `INSERT INTO "RuntimeConfig" (key, value, "createdAt", "updatedAt")
       VALUES ('api_key', $1, now(), now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now()`,
      [LICENSE_API_KEY],
    );
  } finally {
    await db.end();
  }

  // Runs the built bundle, as the production image does. `npm run build` must run first.
  const child = spawn(process.execPath, ['dist/main.js'], { cwd: ROOT, env, stdio: ['ignore', 'inherit', 'inherit'] });

  await waitForHttp(`${API_URL}/`, child, 120_000);

  return () => {
    // Only this run's API process is stopped.
    if (child.exitCode === null) child.kill('SIGTERM');
  };
}
