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

describe('MySQL Message key indexes', () => {
  const sql = readFileSync('prisma/mysql-migrations/20261229200000_add_message_key_indexes/migration.sql', 'utf8');
  const service = readFileSync('src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts', 'utf8');

  // MySQL only uses the index of a generated column when the query repeats its expression, with the same charset in
  // the path literal and the collation of JSON strings. A mismatch gives no error, only a slow query.
  it.each([
    ['keyIdIndexed', 'id'],
    ['keyRemoteJidIndexed', 'remoteJid'],
  ])('generates %s with the expression the raw queries filter by', (column, field) => {
    const definition = sql.split('\n').find((line) => line.includes(`ADD COLUMN \`${column}\``));

    expect(definition).toContain(`(JSON_UNQUOTE(JSON_EXTRACT(\`key\`, _utf8mb4'$.${field}')))`);
    expect(definition).toContain('COLLATE utf8mb4_bin');
    expect(service).toContain(`JSON_UNQUOTE(JSON_EXTRACT(\\\`key\\\`, '$.${field}')) = `);
  });

  it('does not limit the size of the ids, which the sender of a message chooses', () => {
    expect(sql.match(/ADD COLUMN `\w+` TEXT /g)).toHaveLength(2);
  });

  it('creates both indexes, and declares them in the schema so that migrate dev keeps them', () => {
    const schema = readFileSync('prisma/mysql-schema.prisma', 'utf8');

    expect(sql).toContain('ADD INDEX `Message_instanceId_keyId_idx` (`instanceId`, `keyIdIndexed`(191))');
    expect(sql).toContain(
      'ADD INDEX `Message_instanceId_remoteJid_idx` (`instanceId`, `keyRemoteJidIndexed`(191), `messageTimestamp`)',
    );
    expect(schema).toContain('@@index([instanceId, keyIdIndexed(length: 191)], map: "Message_instanceId_keyId_idx")');
    expect(schema).toContain(
      '@@index([instanceId, keyRemoteJidIndexed(length: 191), messageTimestamp], map: "Message_instanceId_remoteJid_idx")',
    );
  });

  it('declares the generated columns in the schema, out of the client, so that migrate dev keeps them', () => {
    const schema = readFileSync('prisma/mysql-schema.prisma', 'utf8');
    for (const column of ['keyIdIndexed', 'keyRemoteJidIndexed']) {
      expect(schema).toMatch(new RegExp(`${column}\\s+String\\?\\s+@ignore`));
    }
  });
});
