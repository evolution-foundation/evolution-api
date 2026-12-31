import { postgresSchemaFrom, postgresTable } from '@api/repository/repository.service';
import { describe, expect, it } from 'vitest';

describe('postgresSchemaFrom', () => {
  it('reads the schema query parameter', () => {
    expect(postgresSchemaFrom('postgresql://user:pass@db:5432/evolution?schema=evolution_api')).toBe('evolution_api');
  });

  it('reads it next to other parameters', () => {
    expect(postgresSchemaFrom('postgresql://user:pass@db:5432/evolution?sslmode=require&schema=tenant_a')).toBe(
      'tenant_a',
    );
  });

  it('returns undefined without a schema parameter, so the adapter keeps its default', () => {
    expect(postgresSchemaFrom('postgresql://user:pass@db:5432/evolution')).toBeUndefined();
    expect(postgresSchemaFrom('postgresql://user:pass@db:5432/evolution?schema=')).toBeUndefined();
  });

  it('returns undefined for a value that is not a URL', () => {
    expect(postgresSchemaFrom('not a url')).toBeUndefined();
  });
});

describe('postgresTable', () => {
  it('names the schema of the connection string', () => {
    expect(postgresTable('Message', 'postgresql://user:pass@db:5432/evolution?schema=evolution_api')).toBe(
      '"evolution_api"."Message"',
    );
  });

  it('escapes a quote in the schema name', () => {
    expect(postgresTable('Message', 'postgresql://user:pass@db:5432/evolution?schema=tenant%22a')).toBe(
      '"tenant""a"."Message"',
    );
  });

  it('leaves the table unqualified without a schema parameter', () => {
    expect(postgresTable('Message', 'postgresql://user:pass@db:5432/evolution')).toBe('"Message"');
  });
});
