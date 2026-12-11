import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  shouldHandleSocketClose,
  SocketRestartError,
} from '../../src/api/integrations/channel/whatsapp/helpers/socketRestart.helper';

test('skips the close caused by an explicit restart', () => {
  assert.equal(shouldHandleSocketClose(new SocketRestartError('restart')), false);
});

test('lets a real close reach the existing reconnection rules', () => {
  assert.equal(shouldHandleSocketClose(new Error('restart')), true);
  assert.equal(shouldHandleSocketClose(undefined), true);
});

test('a restart close does not suppress a subsequent real close', () => {
  const restart = new SocketRestartError('restart');
  assert.equal(shouldHandleSocketClose(restart), false);
  assert.equal(shouldHandleSocketClose(new Error('connection closed')), true);
  assert.equal(shouldHandleSocketClose(restart), false);
});
