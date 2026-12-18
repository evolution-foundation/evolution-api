import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// psql_bouncer runs the postgresql migrations, so its Message model must declare the same indexes.
const messageIndexes = (file: string) => {
  const schema = readFileSync(`prisma/${file}`, 'utf8');
  const model = schema.slice(schema.indexOf('model Message {'));
  return model
    .slice(0, model.indexOf('\n}'))
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('@@index'));
};

describe('psql_bouncer schema', () => {
  it('declares the same Message indexes as the postgresql schema', () => {
    expect(messageIndexes('psql_bouncer-schema.prisma')).toEqual(messageIndexes('postgresql-schema.prisma'));
  });
});

describe('Instance indexes', () => {
  // Created by migration 20260527000000_add_index_instance_client_name_token_number; declared here so that
  // prisma migrate dev does not generate a migration dropping them.
  it.each(['postgresql-schema.prisma', 'psql_bouncer-schema.prisma', 'mysql-schema.prisma'])(
    'declares the clientName, token and number indexes in %s',
    (file) => {
      const schema = readFileSync(`prisma/${file}`, 'utf8');
      const model = schema.slice(schema.indexOf('model Instance {'));
      const block = model.slice(0, model.indexOf('\n}'));
      for (const column of ['clientName', 'token', 'number']) expect(block).toContain(`@@index([${column}])`);
    },
  );
});
