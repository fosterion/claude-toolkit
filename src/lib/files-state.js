// Shape and location of the uploaded-files state shared by the service worker (which owns and
// writes it, see background/files-service.js) and the popup (which only reads it).
//
// chrome.storage.session:
//   files:     { orgId, items, revision, status: idle|loading|ready|error, loaded, error, loadedAt }
//   deleteJob: { id, orgId, status: running|stopping|done|stopped|failed|interrupted,
//                total, processed, deleted, failures: { [fileUuid]: message }, error, startedAt, finishedAt }

export const FILES_KEY = 'files';
export const JOB_KEY = 'deleteJob';

export function isJobActive(job) {
  return job?.status === 'running' || job?.status === 'stopping';
}

export async function readFilesState() {
  const stored = await chrome.storage.session.get([FILES_KEY, JOB_KEY]);
  return { files: stored[FILES_KEY] ?? null, job: stored[JOB_KEY] ?? null };
}

/** Calls `callback` with `{ files?, job? }` holding only the parts that changed. Returns an unsubscribe function. */
export function onFilesStateChanged(callback) {
  const listener = (changes, area) => {
    if (area !== 'session') return;
    const patch = {};
    if (FILES_KEY in changes) patch.files = changes[FILES_KEY].newValue ?? null;
    if (JOB_KEY in changes) patch.job = changes[JOB_KEY].newValue ?? null;
    if (Object.keys(patch).length > 0) callback(patch);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
