import { describe, expect, it, vi } from 'vitest';

const pools = vi.hoisted(() => [] as any[]);

vi.mock('pg', () => {
  class Pool {
    listeners: Record<string, (...args: any[]) => void> = {};
    constructor(public options: any) {
      pools.push(this);
    }
    on(event: string, listener: (...args: any[]) => void) {
      this.listeners[event] = listener;
      return this;
    }
  }
  return { default: { Pool } };
});

import { postgresClient } from '@api/integrations/chatbot/chatwoot/libs/postgres.client';

describe('Chatwoot database client', () => {
  it('runs every session in UTC, whatever the server or the connection URI say', async () => {
    postgresClient.getConnection(
      'postgres://user:pass@chatwoot-db:5432/chatwoot?options=-c%20TimeZone%3DAmerica/Sao_Paulo',
    );
    const pool = pools.at(-1);
    const client = { query: vi.fn(async () => undefined) };

    pool.listeners.connect?.(client);

    expect(client.query).toHaveBeenCalledWith("SET TIME ZONE 'UTC'");
  });
});
