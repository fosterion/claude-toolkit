import assert from 'node:assert/strict';
import { test } from 'node:test';

import { extractUuid } from '../src/lib/settings.js';

const ORG = '11111111-2222-4333-8444-555555555555';

test('extractUuid accepts a bare UUID, in any case and with whitespace', () => {
  assert.equal(extractUuid(ORG), ORG);
  assert.equal(extractUuid(`  ${ORG.toUpperCase()}\n`), ORG);
});

test('extractUuid takes the organization ID out of a pasted request URL', () => {
  const url = `https://claude.ai/api/organizations/${ORG}/account/files/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`;
  assert.equal(extractUuid(url), ORG);
});

test('extractUuid returns null for anything else', () => {
  assert.equal(extractUuid(''), null);
  assert.equal(extractUuid('not-an-id'), null);
  assert.equal(extractUuid(undefined), null);
});
