// Service worker: does the long-running work (loading the file list, bulk deletes) so it keeps
// going after the popup closes, and shows the progress of a deletion on the toolbar badge.

import { deleteFile, iterateFiles, listOrganizations } from '../lib/claude-api.js';
import { isJobActive } from '../lib/files-state.js';
import { getSettings } from '../lib/settings.js';
import { createFilesService } from './files-service.js';

const BADGE_COLORS = { progress: '#c96442', error: '#c0392b', success: '#2e7d4f' };

// An idle service worker is shut down after 30 s. Extension API calls reset that timer; this one
// covers stretches without any, such as waiting out a rate limit.
function keepAlive() {
  const timer = setInterval(() => chrome.runtime.getPlatformInfo(), 20_000);
  return () => clearInterval(timer);
}

function compactCount(count) {
  return count >= 1000 ? `${Math.floor(count / 1000)}k` : String(count);
}

function updateBadge(job) {
  let text = '';
  let color = BADGE_COLORS.progress;
  if (isJobActive(job)) {
    text = compactCount(job.total - job.processed);
  } else if (job && (job.status === 'failed' || job.status === 'interrupted' || Object.keys(job.failures).length > 0)) {
    text = '!';
    color = BADGE_COLORS.error;
  } else if (job?.status === 'done') {
    text = '✓';
    color = BADGE_COLORS.success;
  }
  chrome.action.setBadgeText({ text });
  if (text) {
    chrome.action.setBadgeBackgroundColor({ color });
    chrome.action.setBadgeTextColor?.({ color: '#ffffff' });
  }
}

const files = createFilesService({
  api: { iterateFiles, deleteFile },
  storage: chrome.storage.session,
  getOrgId: async () => (await getSettings()).orgId,
  onJobChange: updateBadge,
  keepAlive,
});

const handlers = {
  // Any message wakes the worker; this one just waits until the stored state has been checked.
  ping: () => files.ready,
  'files/load': () => {
    files.load(); // runs in the background; progress goes to storage
  },
  'files/delete': ({ ids }) => files.startDelete(ids),
  'files/stop': () => files.stop(),
  'files/dismissJob': () => files.dismissJob(),
  'orgs/list': () => listOrganizations(),
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = handlers[message?.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(message))
    .then(
      (result) => sendResponse({ ok: true, result: result ?? null }),
      (error) => sendResponse({ ok: false, error: error?.message ?? String(error) }),
    );
  return true; // the response is sent asynchronously
});
