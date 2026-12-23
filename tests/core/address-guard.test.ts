import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isLoopbackAddress, isPublicAddress, isUnspecifiedAddress } from '../../src/core/address-guard.ts';

/**
 * The address decision, on its own.
 *
 * This is the rule that keeps a hostile document from making `luigi` probe its
 * operator's network, so it is tested as a table rather than only through a
 * request that happens to be refused.
 */

const REFUSED: readonly string[] = [
  '0.0.0.0',
  '0.255.255.255',
  '10.0.0.0',
  '10.1.2.3',
  '100.64.0.1',
  '100.127.255.254',
  '127.0.0.1',
  '127.1.2.3',
  '169.254.169.254',
  '172.16.0.1',
  '172.31.255.255',
  '192.0.0.1',
  '192.0.2.10',
  '192.88.99.1',
  '192.168.0.1',
  '192.168.255.255',
  '198.18.0.0',
  '198.19.255.255',
  '198.51.100.7',
  '203.0.113.7',
  '224.0.0.1',
  '239.255.255.255',
  '240.0.0.1',
  '255.255.255.255',
  '::',
  '::1',
  '::ffff:127.0.0.1',
  '::ffff:10.0.0.1',
  'fe80::1',
  'fec0::1',
  'fc00::1',
  'fd12:3456::1',
  'ff02::1',
  '2001:db8::1',
  'not an address',
  '',
];

const ALLOWED: readonly string[] = [
  '1.1.1.1',
  '8.8.8.8',
  '93.184.216.34',
  '172.15.255.255',
  '172.32.0.1',
  '192.0.1.1',
  '203.0.114.1',
  '223.255.255.255',
  '2606:4700:4700::1111',
  '2001:4860:4860::8888',
  '::ffff:8.8.8.8',
];

test('an address on the operator network is refused', () => {
  for (const address of REFUSED) {
    assert.equal(isPublicAddress(address), false, `${address} must not be reachable`);
  }
});

test('a globally routable address is allowed', () => {
  for (const address of ALLOWED) {
    assert.equal(isPublicAddress(address), true, `${address} must be reachable`);
  }
});

test('the loopback interface is its own question, and only its own', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('127.255.255.254'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('10.0.0.1'), false);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), false, 'a mapped address is not the loopback interface');
  assert.equal(isLoopbackAddress('8.8.8.8'), false);
});

test('only the wildcard literal is unspecified', () => {
  for (const address of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0']) {
    assert.equal(isUnspecifiedAddress(address), true, `${address} is a wildcard`);
  }
  for (const address of ['127.0.0.1', '::1', '192.168.1.5', '::ffff:127.0.0.1', '8.8.8.8']) {
    assert.equal(isUnspecifiedAddress(address), false, `${address} is a specific address`);
  }
});
