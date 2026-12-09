// Uploaded files: the list and the bulk-delete job. Runs in the service worker, so loading and
// deleting continue after the popup is closed. State is mirrored to chrome.storage.session
// (see lib/files-state.js); the popup renders it and sends commands.

import { FILES_KEY, JOB_KEY, isJobActive } from '../lib/files-state.js';

const DELETE_CONCURRENCY = 3;
const MAX_CONSECUTIVE_FAILURES = 5;
const PERSIST_INTERVAL_MS = 400;

const INITIAL_FILES = Object.freeze({
  orgId: '',
  items: [],
  revision: 0, // bumped when `items` is replaced as a whole (not when deleted files are taken out)
  status: 'idle',
  loaded: 0,
  error: null,
  loadedAt: null,
});

/** Keeps only what the popup needs, so the list stays small in session storage. */
export function compactFile(file) {
  return {
    file_uuid: file.file_uuid,
    file_name: file.file_name ?? '',
    size_bytes: file.size_bytes ?? 0,
    mime_type: file.mime_type ?? '',
    created_at: file.created_at ?? null,
    surface: file.surface ?? '',
    chats: Array.isArray(file.conversation_uuids) ? file.conversation_uuids.length : 0,
    project: file.project ? (typeof file.project.name === 'string' ? file.project.name : 'Project') : null,
  };
}

/**
 * @param api        { iterateFiles(orgId), deleteFile(orgId, fileUuid) } from lib/claude-api.js
 * @param storage    chrome.storage.session (or anything with the same get/set)
 * @param getOrgId   async () => the organization ID from the settings
 * @param onJobChange called with the job whenever it changes (used for the toolbar badge)
 * @param keepAlive  () => release; keeps the service worker awake during long operations
 */
export function createFilesService({ api, storage, getOrgId, onJobChange = () => {}, keepAlive = () => () => {} }) {
  let files = { ...INITIAL_FILES };
  let job = null;
  let loadToken = 0;
  let loading = null;
  let running = null;
  let deletedDuringLoad = new Set();
  let stopRequested = false;
  let persistTimer = null;

  const ready = hydrate();

  async function hydrate() {
    const stored = await storage.get([FILES_KEY, JOB_KEY]);
    files = stored[FILES_KEY] ?? { ...INITIAL_FILES };
    job = stored[JOB_KEY] ?? null;
    // Anything still marked as in progress was being done by a previous service worker that got shut down.
    let changed = false;
    if (files.status === 'loading') {
      files = { ...files, status: 'error', error: 'loading was interrupted. Reload to try again' };
      changed = true;
    }
    if (isJobActive(job)) {
      job = { ...job, status: 'interrupted', finishedAt: Date.now() };
      changed = true;
    }
    if (changed) {
      onJobChange(job);
      await persist();
    }
  }

  async function persist() {
    clearTimeout(persistTimer);
    persistTimer = null;
    try {
      await storage.set({ [FILES_KEY]: files, [JOB_KEY]: job });
    } catch (error) {
      console.error('Could not save the files state', error);
    }
  }

  function schedulePersist() {
    persistTimer ??= setTimeout(persist, PERSIST_INTERVAL_MS);
  }

  function replaceItems(items, patch = {}) {
    files = { ...files, ...patch, items, revision: files.revision + 1 };
  }

  function removeItem(orgId, fileUuid) {
    if (files.orgId !== orgId) return;
    const index = files.items.findIndex((file) => file.file_uuid === fileUuid);
    if (index !== -1) files.items.splice(index, 1);
    if (files.status === 'loading') deletedDuringLoad.add(fileUuid);
  }

  // --- Loading the list --------------------------------------------------------------------------

  function load() {
    loading = runLoad().catch((error) => console.error('Loading files failed', error));
    return loading;
  }

  async function runLoad() {
    await ready;
    const orgId = await getOrgId();
    if (!orgId) return;
    if (files.status === 'loading' && files.orgId === orgId) return; // already loading

    const token = ++loadToken;
    // A first load shows files as they arrive; a refresh keeps the old list until the new one is complete.
    const progressive = files.orgId !== orgId || files.items.length === 0;
    deletedDuringLoad = new Set();
    if (files.orgId !== orgId) replaceItems([], { orgId, loadedAt: null });
    files = { ...files, status: 'loading', loaded: 0, error: null };
    await persist();

    const release = keepAlive();
    const fresh = [];
    const notDeleted = (file) => !deletedDuringLoad.has(file.file_uuid);
    try {
      for await (const page of api.iterateFiles(orgId)) {
        if (token !== loadToken) return;
        fresh.push(...page.map(compactFile));
        files = { ...files, loaded: fresh.length };
        if (progressive) replaceItems(fresh.filter(notDeleted));
        schedulePersist();
      }
      if (token !== loadToken) return;
      replaceItems(fresh.filter(notDeleted), { status: 'ready', loadedAt: Date.now() });
    } catch (error) {
      if (token !== loadToken) return;
      files = { ...files, status: 'error', error: error.message };
    } finally {
      release();
      if (token === loadToken) await persist();
    }
  }

  // --- Deleting ----------------------------------------------------------------------------------

  async function startDelete(ids) {
    await ready;
    if (!Array.isArray(ids)) throw new Error('Expected a list of file IDs.');
    if (isJobActive(job)) throw new Error('A deletion is already running.');
    const known = new Set(files.items.map((file) => file.file_uuid));
    const queue = [...new Set(ids)].filter((id) => known.has(id));
    if (queue.length === 0) throw new Error('None of the selected files are in the list any more.');

    stopRequested = false;
    job = {
      id: crypto.randomUUID(),
      orgId: files.orgId,
      status: 'running',
      total: queue.length,
      processed: 0,
      deleted: 0,
      failures: {},
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    };
    onJobChange(job);
    await persist();
    running = runJob(job, queue);
    return { jobId: job.id };
  }

  async function runJob(current, queue) {
    const release = keepAlive();
    let consecutiveFailures = 0;
    let fatalError = null;

    const worker = async () => {
      while (queue.length > 0 && !stopRequested && !fatalError) {
        const fileUuid = queue.shift();
        try {
          await api.deleteFile(current.orgId, fileUuid);
          current.deleted++;
          consecutiveFailures = 0;
          removeItem(current.orgId, fileUuid);
        } catch (error) {
          current.failures[fileUuid] = error.message;
          consecutiveFailures++;
          if (error.status === 401 || error.status === 403) {
            fatalError = error;
          } else if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            fatalError = new Error(`${MAX_CONSECUTIVE_FAILURES} deletions in a row failed`);
          }
        }
        current.processed++;
        onJobChange(current);
        schedulePersist();
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, queue.length) }, worker));
    } finally {
      current.status = fatalError ? 'failed' : current.processed < current.total ? 'stopped' : 'done';
      current.error = fatalError ? fatalError.message : null;
      current.finishedAt = Date.now();
      release();
      onJobChange(current);
      await persist();
    }
  }

  async function stop() {
    await ready;
    if (!isJobActive(job)) return;
    stopRequested = true;
    job.status = 'stopping';
    onJobChange(job);
    await persist();
  }

  /** Forgets the result of a finished job (the popup's "dismiss"). */
  async function dismissJob() {
    await ready;
    if (isJobActive(job)) return;
    job = null;
    onJobChange(job);
    await persist();
  }

  /** Resolves once the current load and delete job (if any) have finished. */
  async function idle() {
    await Promise.all([loading, running]);
  }

  return { ready, load, startDelete, stop, dismissJob, idle };
}
