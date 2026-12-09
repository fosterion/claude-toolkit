// Tests for the claude.ai API client with chrome.* and fetch mocked out. Run: npm test

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { ClaudeApiError, deleteFile, iterateFiles, listOrganizations } from '../src/lib/claude-api.js';

const ORG = '11111111-2222-4333-8444-555555555555';
const FILES_URL = `https://claude.ai/api/organizations/${ORG}/account/files`;

let requests;
let respond; // (url: URL, init) => { status?, body?, headers? }
let failNextInjections;

globalThis.chrome = {
  tabs: {
    query: async () => [{ id: 7, status: 'complete', discarded: false, url: 'https://claude.ai/new' }],
    get: async (id) => ({ id, status: 'complete', url: 'https://claude.ai/new' }),
    create: async () => assert.fail('no tab should be created while one is open'),
    onUpdated: { addListener() {}, removeListener() {} },
    onRemoved: { addListener() {}, removeListener() {} },
  },
  scripting: {
    // Runs the injected function right here, against the mocked fetch below.
    executeScript: async ({ target, func, args }) => {
      assert.equal(target.tabId, 7);
      if (failNextInjections > 0) {
        failNextInjections--;
        throw new Error('Frame with ID 0 was removed.');
      }
      return [{ result: await func(...args) }];
    },
  },
};

globalThis.fetch = async (url, init) => {
  requests.push({ url: new URL(url), method: init.method ?? 'GET', credentials: init.credentials });
  const { status = 200, body = null, headers = {} } = respond(new URL(url), init);
  const text = body === null ? null : typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers });
};

const makeFiles = (from, to) =>
  Array.from({ length: to - from }, (_, i) => ({ file_uuid: `file-${from + i}`, file_name: `f${from + i}.txt` }));

async function collect(iterator) {
  const pages = [];
  for await (const page of iterator) pages.push(page);
  return pages;
}

beforeEach(() => {
  requests = [];
  failNextInjections = 0;
  respond = () => assert.fail('unexpected request');
});

test('iterateFiles follows next_cursor until it is null', async () => {
  const pages = {
    '': { files: makeFiles(0, 50), next_cursor: 'c1' },
    c1: { files: makeFiles(50, 100), next_cursor: 'c2' },
    c2: { files: makeFiles(100, 120), next_cursor: null },
  };
  respond = (url) => ({ body: pages[url.searchParams.get('cursor') ?? ''] });

  const result = await collect(iterateFiles(ORG));

  assert.deepEqual(result.map((page) => page.length), [50, 50, 20]);
  assert.deepEqual(
    requests.map((r) => r.url.search),
    ['?limit=50', '?limit=50&cursor=c1', '?limit=50&cursor=c2'],
  );
  assert.ok(requests.every((r) => r.url.href.startsWith(FILES_URL) && r.credentials === 'include'));
});

test('iterateFiles fails loudly when the server ignores the cursor', async () => {
  respond = () => ({ body: { files: makeFiles(0, 50), next_cursor: 'c1' } });
  const pages = [];

  await assert.rejects(async () => {
    for await (const page of iterateFiles(ORG)) pages.push(page);
  }, /pagination/);
  assert.equal(pages.length, 1, 'the first page is still delivered');
  assert.equal(requests.length, 2);
});

test('iterateFiles rejects a response without a files array', async () => {
  respond = () => ({ body: '<html>Just a moment...</html>', headers: { 'content-type': 'text/html' } });
  await assert.rejects(collect(iterateFiles(ORG)), /Unexpected response/);
});

test('deleteFile sends DELETE to the file URL', async () => {
  respond = () => ({ status: 204 });
  await deleteFile(ORG, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'DELETE');
  assert.equal(requests[0].url.href, `${FILES_URL}/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`);
});

test('rate limits are retried after Retry-After', async () => {
  let calls = 0;
  respond = () => (++calls < 3 ? { status: 429, headers: { 'retry-after': '0' } } : { status: 204 });
  await deleteFile(ORG, 'some-file');
  assert.equal(requests.length, 3);
});

test('auth errors are not retried and carry the status', async () => {
  respond = () => ({ status: 403, body: { error: { message: 'Forbidden' } } });
  await assert.rejects(deleteFile(ORG, 'some-file'), (error) => {
    assert.ok(error instanceof ClaudeApiError);
    assert.equal(error.status, 403);
    assert.match(error.message, /HTTP 403.*Forbidden/);
    return true;
  });
  assert.equal(requests.length, 1);
});

test('a missing or malformed organization ID is rejected before any request', async () => {
  await assert.rejects(deleteFile('', 'some-file'), /Organization ID is not set/);
  await assert.rejects(deleteFile('../../evil', 'some-file'), /Organization ID is not set/);
  assert.equal(requests.length, 0);
});

test('a failed injection is retried in a freshly looked-up tab', async () => {
  failNextInjections = 1;
  respond = () => ({ status: 204 });
  await deleteFile(ORG, 'some-file');
  assert.equal(requests.length, 1);
});

test('listOrganizations returns uuid and name', async () => {
  respond = (url) => {
    assert.equal(url.pathname, '/api/organizations');
    return { body: [{ uuid: ORG, name: 'Personal', capabilities: ['chat'] }, { name: 'broken' }] };
  };
  assert.deepEqual(await listOrganizations(), [{ uuid: ORG, name: 'Personal' }]);
});
