import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatEventTimestamp } from '../../src/utils/formatEventTimestamp.ts';

const expected = '2026-01-01T01:02:03.456Z';

for (const { zone, offset } of [
  { zone: 'UTC-03:00', offset: 180 },
  { zone: 'UTC', offset: 0 },
  { zone: 'UTC+05:30', offset: -330 },
]) {
  test(`serializes the same instant as UTC at ${zone}`, ({ mock }) => {
    const instant = new Date(expected);
    mock.method(instant, 'getTimezoneOffset', () => offset);

    assert.equal(formatEventTimestamp(instant), expected);
  });
}
