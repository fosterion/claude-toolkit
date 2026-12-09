// Tests for the service-worker side of "Uploaded files": loading the list and the delete job.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compactFile, createFilesService } from '../src/background/files-service.js';

const ORG = '11111111-2222-4333-8444-555555555555';

const rawFile = (id, extra = {}) => ({
  file_uuid: id,
  file_name: `${id}.pdf`,
  size_bytes: 100,
  mime_type: 'application/pdf',
  created_at: '2026-11-04T07:18:07.311628Z',
  surface: 'chat',
  conversation_uuids: [],
  conversation_session_ids: {},
  project: null,
  ...extra,
});

const readyFiles = (ids) => ({
  orgId: ORG,
  items: ids.map((id) => compactFile(rawFile(id))),
  revision: 5,
  status: 'ready',
  loaded: ids.length,
  error: null,
  loadedAt: 1,
});

function fakeStorage(initial = {}) {
  const data = structuredClone(initial);
  return {
    data,
    async get(keys) {
      return Object.fromEntries(keys.filter((key) => key in data).map((key) => [key, structuredClone(data[key])]));
    },
    async set(values) {
      Object.assign(data, structuredClone(values));
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('condition was not met in time');
}

function setup({ initial = {}, pages = [], failures = {}, beforePage = {}, deleteGate = null } = {}) {
  const storage = fakeStorage(initial);
  const deleted = [];
  const jobUpdates = [];
  const api = {
    async *iterateFiles(orgId) {
      assert.equal(orgId, ORG);
      for (const [index, page] of pages.entries()) {
        if (beforePage[index]) await beforePage[index]();
        yield page;
      }
    },
    async deleteFile(orgId, id) {
      assert.equal(orgId, ORG);
      if (deleteGate) await deleteGate.promise;
      await Promise.resolve();
      if (failures[id]) throw failures[id];
      deleted.push(id);
    },
  };
  const service = createFilesService({
    api,
    storage,
    getOrgId: async () => ORG,
    onJobChange: (job) => jobUpdates.push(job && job.status),
  });
  return { service, storage, deleted, jobUpdates };
}

const ids = (files) => files.items.map((file) => file.file_uuid);
const httpError = (status, message) => Object.assign(new Error(message), { status });

test('load reads every page into a compact list', async () => {
  const { service, storage } = setup({
    pages: [[rawFile('a', { conversation_uuids: ['c1', 'c2'] }), rawFile('b')], [rawFile('c', { project: { name: 'Research' } })]],
  });

  await service.load();

  const { files } = storage.data;
  assert.equal(files.status, 'ready');
  assert.deepEqual(ids(files), ['a', 'b', 'c']);
  assert.equal(files.items[0].chats, 2);
  assert.equal(files.items[2].project, 'Research');
  assert.ok(files.loadedAt > 0);
  assert.ok(!('conversation_session_ids' in files.items[0]), 'items are compacted');
});

test('a refresh keeps the old list until it completes and drops files deleted meanwhile', async () => {
  const gate = deferred();
  const reachedGate = deferred();
  const { service, storage } = setup({
    initial: { files: readyFiles(['a', 'b', 'c']) },
    pages: [[rawFile('a'), rawFile('b')], [rawFile('c'), rawFile('d')]],
    beforePage: {
      1: async () => {
        reachedGate.resolve();
        await gate.promise;
      },
    },
  });

  const loading = service.load();
  await reachedGate.promise;
  await service.startDelete(['b']);
  await waitFor(() => storage.data.deleteJob?.status === 'done');

  assert.equal(storage.data.files.status, 'loading');
  assert.deepEqual(ids(storage.data.files), ['a', 'c'], 'old list, minus the deleted file');

  gate.resolve();
  await loading;
  assert.equal(storage.data.files.status, 'ready');
  assert.deepEqual(ids(storage.data.files), ['a', 'c', 'd'], 'new list without the file deleted during the load');
});

test('a delete job removes deleted files and records failures', async () => {
  const { service, storage, deleted, jobUpdates } = setup({
    initial: { files: readyFiles(['a', 'b', 'c', 'd']) },
    failures: { c: httpError(400, 'HTTP 400 (File is in use)') },
  });

  await service.startDelete(['a', 'c', 'd', 'not-in-the-list']);
  await service.idle();

  const job = storage.data.deleteJob;
  assert.equal(job.status, 'done');
  assert.equal(job.total, 3);
  assert.equal(job.processed, 3);
  assert.equal(job.deleted, 2);
  assert.deepEqual(job.failures, { c: 'HTTP 400 (File is in use)' });
  assert.deepEqual(deleted.sort(), ['a', 'd']);
  assert.deepEqual(ids(storage.data.files), ['b', 'c']);
  assert.equal(storage.data.files.revision, 5, 'removals do not count as a new list');
  assert.equal(jobUpdates.at(-1), 'done');
});

test('an auth error stops the job', async () => {
  const fileIds = ['a', 'b', 'c', 'd', 'e', 'f'];
  const { service, storage } = setup({
    initial: { files: readyFiles(fileIds) },
    failures: Object.fromEntries(fileIds.map((id) => [id, httpError(403, 'HTTP 403: access denied')])),
  });

  await service.startDelete(fileIds);
  await service.idle();

  const job = storage.data.deleteJob;
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'HTTP 403: access denied');
  assert.ok(job.processed < job.total, 'remaining files are not attempted');
});

test('stop lets in-flight deletions finish and marks the job stopped', async () => {
  const fileIds = Array.from({ length: 10 }, (_, i) => `f${i}`);
  const gate = deferred();
  const { service, storage } = setup({ initial: { files: readyFiles(fileIds) }, deleteGate: gate });

  await service.startDelete(fileIds);
  await service.stop();
  assert.equal(storage.data.deleteJob.status, 'stopping');
  gate.resolve();
  await service.idle();

  const job = storage.data.deleteJob;
  assert.equal(job.status, 'stopped');
  assert.equal(job.processed, 3, 'only the deletions already in flight');
  assert.equal(storage.data.files.items.length, 7);
});

test('a second job is refused while one is running', async () => {
  const gate = deferred();
  const { service } = setup({ initial: { files: readyFiles(['a', 'b']) }, deleteGate: gate });

  await service.startDelete(['a']);
  await assert.rejects(service.startDelete(['b']), /already running/);
  gate.resolve();
  await service.idle();
});

test('work left in progress by a previous service worker is marked interrupted', async () => {
  const { service, storage, jobUpdates } = setup({
    initial: {
      files: { ...readyFiles(['a']), status: 'loading' },
      deleteJob: { id: 'j', orgId: ORG, status: 'running', total: 5, processed: 2, deleted: 2, failures: {}, error: null },
    },
  });

  await service.ready;

  assert.equal(storage.data.deleteJob.status, 'interrupted');
  assert.equal(storage.data.files.status, 'error');
  assert.deepEqual(ids(storage.data.files), ['a'], 'the list loaded before is kept');
  assert.deepEqual(jobUpdates, ['interrupted']);
});
