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
