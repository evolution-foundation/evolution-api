/* eslint-disable @typescript-eslint/no-unused-vars */
// Self-hosted build: license activation removed.
//
// Upstream v2.4.0 blocks every business route with HTTP 503 LICENSE_REQUIRED
// until the instance registers with the Evolution Foundation licensing server,
// and sends AUTHENTICATION_API_KEY, version, uptime and heartbeats to it.
//
// This file keeps the same exports so the rest of the code base (main.ts,
// license.router.ts, integrity.ts) compiles unchanged, but:
//   - the instance is always active from boot (no 503 gate, no /manager login step)
//   - nothing here makes a network call: no activation, no heartbeat, no
//     deactivation on shutdown, no registration flow
//   - the global API key never leaves the server
//
// The instance ID is still created in the local RuntimeConfig table so the
// upstream migration stays valid and the manager UI gets a stable value.

import { Logger } from '@config/logger.config';
import { createHash } from 'crypto';
import { NextFunction, Request, Response } from 'express';

import { RuntimeContextSnapshot } from './model';
import { loadOrCreateInstanceID } from './store';

const logger = new Logger('Licensing');

const DOCS_URL = 'https://docs.evolutionfoundation.com.br/licensing';
const LOCAL_KEY = 'self-hosted-local';
const DISABLED_MESSAGE = 'license activation is disabled in this self-hosted build';

interface InitializeOptions {
  tier?: string;
  version?: string;
  globalApiKey?: string;
}

export class RuntimeContext {
  public apiKey = '';
  public instanceId = '';
  public tier: string;
  public version: string;
  public registerUrl = '';
  public registerToken = '';
  public registerRedirectUri = '';

  private active = false;
  private ctxHash: Buffer = Buffer.alloc(32);

  constructor(
    public readonly globalApiKey: string,
    tier: string,
    version: string,
  ) {
    this.tier = tier;
    this.version = version;
  }

  isActive(): boolean {
    return this.active;
  }

  setActive(active: boolean): void {
    this.active = active;
  }

  contextHash(): Buffer {
    return this.ctxHash;
  }

  recomputeContextHash(): void {
    this.ctxHash = createHash('sha256')
      .update(this.apiKey + this.instanceId)
      .digest();
  }

  // Message counters are kept as no-ops: nothing is ever reported.
  trackMessageSent(): void {}

  trackMessageRecv(): void {}

  collectAndResetSent(): number {
    return 0;
  }

  collectAndResetRecv(): number {
    return 0;
  }

  snapshot(): RuntimeContextSnapshot {
    return {
      active: this.active,
      apiKey: this.apiKey,
      instanceId: this.instanceId,
      tier: this.tier,
      version: this.version,
      registerUrl: this.registerUrl,
    };
  }
}

let globalRC: RuntimeContext | null = null;

export function trackMessageSent(): void {}
export function trackMessageRecv(): void {}

/** Boots the runtime as active, using only the local database. */
export async function initializeRuntime(opts: InitializeOptions = {}): Promise<RuntimeContext> {
  const tier = opts.tier || 'evolution-api';
  const version = opts.version || 'unknown';

  // The global API key is deliberately not stored on the context: it is never
  // sent anywhere by this build.
  const rc = new RuntimeContext('', tier, version);

  try {
    rc.instanceId = await loadOrCreateInstanceID();
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2021') {
      logger.error('The RuntimeConfig table was not found in the database.');
      logger.error('Run the migration and restart:  npm run db:deploy');
      logger.error(`Docs: ${DOCS_URL}`);
      process.exit(1);
    }
    throw err;
  }

  rc.apiKey = LOCAL_KEY;
  rc.recomputeContextHash();
  rc.setActive(true);
  logger.info('Self-hosted build: license activation disabled, no licensing server calls');

  globalRC = rc;
  return rc;
}

/** Validates context. Returns [active, registerUrl]. */
export function validateContext(rc: RuntimeContext | null): [boolean, string] {
  if (!rc) return [false, ''];
  return [rc.isActive(), ''];
}

/** Kept for compatibility. The runtime is always active, so this never blocks. */
export function gateMiddleware(rc: RuntimeContext) {
  return (_req: Request, res: Response, next: NextFunction) => {
    const [valid] = validateContext(rc);
    if (!valid) {
      // Only reachable if initializeRuntime was skipped; fail closed with a local error.
      return res.status(503).json({ error: 'service not ready', code: 'RUNTIME_NOT_INITIALIZED' });
    }
    next();
  };
}

export async function completeActivation(
  _rc: RuntimeContext,
  _authCodeOrKey: string,
  _tier: string,
  _customerId: number,
): Promise<void> {
  throw new Error(DISABLED_MESSAGE);
}

/** No heartbeat in this build. Returns an inert, unref'd timer to keep the signature. */
export function startHeartbeat(_rc: RuntimeContext, _startTime: Date): NodeJS.Timeout {
  const t = setTimeout(() => {}, 0);
  t.unref();
  return t;
}

/** No deactivation call in this build. */
export async function shutdown(_rc: RuntimeContext | null): Promise<void> {}

export async function initRegistration(_rc: RuntimeContext, _redirectUri?: string): Promise<string> {
  throw new Error(DISABLED_MESSAGE);
}

export async function activateWithCode(_rc: RuntimeContext, _code: string): Promise<void> {
  throw new Error(DISABLED_MESSAGE);
}

export function publicSnapshot(rc: RuntimeContext): {
  status: 'active' | 'inactive';
  instance_id: string;
  api_key?: string;
} {
  return {
    status: rc.isActive() ? 'active' : 'inactive',
    instance_id: rc.instanceId,
  };
}

export function getRuntimeContext(): RuntimeContext | null {
  return globalRC;
}
