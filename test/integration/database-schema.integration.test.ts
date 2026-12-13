import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DATABASE_URI } from './env';

const db = new Client({ connectionString: DATABASE_URI });

beforeAll(() => db.connect());
afterAll(() => db.end());

const indexes = async (table: string) =>
  (await db.query('SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1', [table])).rows as {
    indexname: string;
    indexdef: string;
  }[];

describe('database schema', () => {
  it('stores chat and contact names longer than 100 characters', async () => {
    const { rows } = await db.query(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
       WHERE (table_name, column_name) IN (('Chat', 'name'), ('Contact', 'pushName'), ('Message', 'pushName'))`,
    );
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.data_type === 'text')).toBe(true);
  });

  it('indexes Instance by clientName, token and number, without making them unique', async () => {
    const defs = await indexes('Instance');
    for (const column of ['clientName', 'token', 'number']) {
      const index = defs.find((def) => def.indexname === `Instance_${column}_idx`);
      expect(index?.indexdef).toBeDefined();
      expect(index?.indexdef).not.toMatch(/UNIQUE/);
    }
  });

  it('has no two Message indexes on the same columns', async () => {
    const definitions = (await indexes('Message')).map((def) => def.indexdef.replace(/INDEX \S+ ON/, 'INDEX ON'));
    expect(new Set(definitions).size).toBe(definitions.length);
  });

  it('uses an index for the JSON path filters Prisma sends on the message key', async () => {
    // Same expression Prisma generates for key: { path: ['id'], equals }; planned with the values, as Prisma's
    // unnamed statements are.
    await db.query('BEGIN');
    try {
      await db.query('SET LOCAL enable_seqscan = off');
      await db.query('SET LOCAL plan_cache_mode = force_custom_plan');
      await db.query(
        `PREPARE key_path(text, text, jsonb) AS SELECT "id" FROM "public"."Message"
         WHERE ("public"."Message"."instanceId" = $1 AND ("public"."Message"."key"#>ARRAY[$2]::text[])::jsonb::jsonb = $3)`,
      );
      const plan = (await db.query(`EXPLAIN EXECUTE key_path('instance-id', 'id', '"ABC"')`)).rows
        .map((row) => row['QUERY PLAN'])
        .join('\n');
      expect(plan).toMatch(/Message_instanceId_keyIdPath_idx/);
    } finally {
      await db.query('ROLLBACK');
    }
  });
});
