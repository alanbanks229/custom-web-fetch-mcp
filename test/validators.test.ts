import test from 'node:test';
import assert from 'node:assert/strict';

import { assertUrlIsSafe, validateUrlInput } from '../src/utils/validators.js';

test('validateUrlInput rejects unsupported protocols', () => {
  assert.throws(() => validateUrlInput('ftp://example.com/file.txt'), /Only HTTP and HTTPS/);
});

test('validateUrlInput rejects embedded credentials', () => {
  assert.throws(() => validateUrlInput('https://user:pass@example.com/private'), /embedded credentials/);
});

test('assertUrlIsSafe rejects localhost and private ranges', async () => {
  await assert.rejects(() => assertUrlIsSafe(new URL('http://localhost:3000/')), /localhost/);
  await assert.rejects(
    () => assertUrlIsSafe(new URL('http://127.0.0.1:3000/')),
    /private or reserved IPv4 ranges/
  );
  await assert.rejects(
    () => assertUrlIsSafe(new URL('http://[::1]:3000/')),
    /private or reserved IPv6 ranges/
  );
});

test('assertUrlIsSafe allows public IP addresses', async () => {
  await assert.doesNotReject(() => assertUrlIsSafe(new URL('http://93.184.216.34/')));
});
