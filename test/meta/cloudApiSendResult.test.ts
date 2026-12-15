import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isMissingCloudApiSendResponse, validateCloudApiSendResult } from '../../src/api/controllers/cloudApiSendResult';

function raiseHttpError(status: number, detail: unknown): never {
  throw { status, message: [detail] };
}

test('returns the same successful message', () => {
  const result = { key: { id: 'message-id' }, message: { conversation: 'Hello' } };
  assert.strictEqual(validateCloudApiSendResult(result, raiseHttpError), result);
});

test('maps a known client error to 400 and preserves the provider fields', () => {
  const result = {
    code: 131009,
    message: 'Invalid parameter',
    error_subcode: 1,
    error_data: { details: 'Invalid value' },
  };

  assert.throws(() => validateCloudApiSendResult(result, raiseHttpError), { status: 400, message: [result] });
});

test('maps an unclassified provider error to 500 and preserves its details', () => {
  const result = { code: 2, error_data: { details: 'Upstream failure' } };

  assert.throws(() => validateCloudApiSendResult(result, raiseHttpError), {
    status: 500,
    message: [{ ...result, message: undefined, error_subcode: undefined }],
  });
});

test('returns a generic 500 for an error without a provider code', () => {
  assert.throws(() => validateCloudApiSendResult({ message: 'Upstream failure' }, raiseHttpError), {
    status: 500,
    message: ['The messaging provider failed to send the message'],
  });
});

test('returns a generic 502 for a missing provider response', () => {
  for (const result of [undefined, null]) {
    assert.throws(() => validateCloudApiSendResult(result, raiseHttpError), {
      status: 502,
      error: 'Bad Gateway',
      message: ['No response from the messaging provider'],
    });
  }
});

test('recognizes the wrapped missing-response error without matching other bad requests', () => {
  for (const result of [undefined, null]) {
    const wrapped = { status: 400, message: [`TypeError: Cannot read properties of ${result} (reading 'message')`] };
    assert.equal(isMissingCloudApiSendResponse(wrapped), true);
  }

  assert.equal(isMissingCloudApiSendResponse({ status: 400, message: ['Invalid request'] }), false);
});
