// Client for claude.ai's internal web API.
//
// Every request is executed inside an open claude.ai tab (via chrome.scripting), so it is a
// same-origin request carrying the user's session, exactly like the web app's own requests.
// This avoids cookie/CORS/CSRF differences an extension-origin request would have.
//
// The API is undocumented and may change without notice.

import { UUID_RE } from './settings.js';

const CLAUDE_ORIGIN = 'https://claude.ai';
const CLAUDE_TAB_PATTERN = `${CLAUDE_ORIGIN}/*`;
const TAB_LOAD_TIMEOUT_MS = 30_000;

const FILES_PAGE_SIZE = 50;
// Query parameter used to request the page after `next_cursor`.
const FILES_CURSOR_PARAM = 'cursor';

const MAX_ATTEMPTS = 4; // for rate limits (429), server errors (5xx) and network errors
const MAX_RETRY_DELAY_MS = 60_000;

export class ClaudeApiError extends Error {
  constructor(message, { status = 0 } = {}) {
    super(message);
    this.name = 'ClaudeApiError';
    this.status = status;
  }
}

// ---------------------------------------------------------------------------------------------
// claude.ai tab management

let claudeTabId = null;
let pendingTab = null;

async function getClaudeTabId() {
  if (claudeTabId !== null) return claudeTabId;
  // Share one lookup between concurrent callers so we never open several tabs at once.
  pendingTab ??= acquireClaudeTab().finally(() => {
    pendingTab = null;
  });
  claudeTabId = await pendingTab;
  return claudeTabId;
}

function forgetClaudeTab(tabId) {
  if (claudeTabId === tabId) claudeTabId = null;
}

async function acquireClaudeTab() {
  const tabs = await chrome.tabs.query({ url: CLAUDE_TAB_PATTERN });
  let tab = tabs.find((t) => !t.discarded && t.status === 'complete') ?? tabs.find((t) => !t.discarded);
  tab ??= await chrome.tabs.create({ url: `${CLAUDE_ORIGIN}/`, active: false });
  await waitForTabLoad(tab.id);
  return tab.id;
}

function isClaudeUrl(url) {
  return typeof url === 'string' && url.startsWith(`${CLAUDE_ORIGIN}/`);
}

function waitForTabLoad(tabId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (error) reject(error);
      else resolve();
    };
    const onUpdated = (id, info, tab) => {
      if (id === tabId && info.status === 'complete' && isClaudeUrl(tab.url)) finish();
    };
    const onRemoved = (id) => {
      if (id === tabId) finish(new ClaudeApiError('The claude.ai tab was closed.'));
    };
    const timer = setTimeout(
      () => finish(new ClaudeApiError('Timed out waiting for claude.ai to load.')),
      TAB_LOAD_TIMEOUT_MS,
    );
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.get(tabId).then(
      (tab) => {
        if (tab.status === 'complete' && isClaudeUrl(tab.url)) finish();
      },
      () => finish(new ClaudeApiError('The claude.ai tab was closed.')),
    );
  });
}

// Injected into the claude.ai tab. Must be self-contained: chrome.scripting serializes it.
async function fetchInPage(url, init) {
  try {
    const response = await fetch(url, { credentials: 'include', ...init });
    return {
      ok: response.ok,
      status: response.status,
      body: await response.text(),
      retryAfter: response.headers.get('retry-after'),
    };
  } catch (error) {
    return { ok: false, status: 0, body: '', networkError: String(error?.message ?? error) };
  }
}

async function fetchViaClaudeTab(url, init) {
  let lastError = null;
  // Second attempt picks a fresh tab in case the cached one was closed, navigated away or discarded.
  for (let attempt = 0; attempt < 2; attempt++) {
    const tabId = await getClaudeTabId();
    try {
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId },
        func: fetchInPage,
        args: [url, init],
      });
      if (injection?.result) return injection.result;
      lastError = new Error('the script returned no result');
    } catch (error) {
      lastError = error;
    }
    forgetClaudeTab(tabId);
  }
  throw new ClaudeApiError(`Couldn't run the request in a claude.ai tab: ${lastError?.message ?? lastError}`);
}

// ---------------------------------------------------------------------------------------------
// Requests

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryDelayMs(retryAfter, attempt) {
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
  return Math.min(1000 * 2 ** (attempt - 1) + Math.random() * 250, MAX_RETRY_DELAY_MS);
}

function errorDetail(body) {
  try {
    const data = JSON.parse(body);
    const detail = data?.error?.message ?? data?.message ?? data?.detail;
    return typeof detail === 'string' ? detail : '';
  } catch {
    return '';
  }
}

function toApiError(response) {
  if (response.networkError) {
    return new ClaudeApiError(`Network error: ${response.networkError}`);
  }
  const { status } = response;
  let message = `HTTP ${status}`;
  if (status === 401 || status === 403) {
    message += ': access denied. Make sure you are signed in to claude.ai and the organization ID in Settings is correct';
  } else if (status === 429) {
    message += ': rate limited by claude.ai. Try again in a minute';
  }
  const detail = errorDetail(response.body);
  if (detail) message += ` (${detail})`;
  return new ClaudeApiError(message, { status });
}

function parseBody(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function request(path, { method = 'GET' } = {}) {
  const init = { method, headers: { accept: 'application/json' } };
  for (let attempt = 1; ; attempt++) {
    const response = await fetchViaClaudeTab(`${CLAUDE_ORIGIN}${path}`, init);
    if (response.ok) return parseBody(response.body);
    const retryable = response.status === 0 || response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS) throw toApiError(response);
    await sleep(retryDelayMs(response.retryAfter, attempt));
  }
}

function orgPath(orgId) {
  if (!UUID_RE.test(orgId ?? '')) {
    throw new ClaudeApiError('Organization ID is not set. Set it in Settings.');
  }
  return `/api/organizations/${orgId}`;
}

// ---------------------------------------------------------------------------------------------
// Endpoints

/** Organizations the signed-in user belongs to: [{ uuid, name }]. */
export async function listOrganizations() {
  const data = await request('/api/organizations');
  if (!Array.isArray(data)) throw new ClaudeApiError('Unexpected response from /api/organizations.');
  return data
    .filter((org) => typeof org?.uuid === 'string')
    .map((org) => ({ uuid: org.uuid, name: typeof org.name === 'string' ? org.name : '' }));
}

/** One page of uploaded files: { files, nextCursor }. */
export async function listFilesPage(orgId, { cursor = null, limit = FILES_PAGE_SIZE } = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor) params.set(FILES_CURSOR_PARAM, cursor);
  const data = await request(`${orgPath(orgId)}/account/files?${params}`);
  if (!Array.isArray(data?.files)) throw new ClaudeApiError('Unexpected response from the files endpoint.');
  return { files: data.files, nextCursor: data.next_cursor || null };
}

/** Yields arrays of uploaded files, page by page, until the whole list is read. */
export async function* iterateFiles(orgId) {
  const seen = new Set();
  let cursor = null;
  while (true) {
    const { files, nextCursor } = await listFilesPage(orgId, { cursor });
    const fresh = files.filter((file) => !seen.has(file.file_uuid));
    for (const file of fresh) seen.add(file.file_uuid);
    if (fresh.length > 0) yield fresh;
    if (!nextCursor || files.length === 0) return;
    if (fresh.length === 0 || nextCursor === cursor) {
      // The server keeps returning the same page: it most likely ignores our cursor parameter.
      throw new ClaudeApiError('The file list pagination is not working (the same page came back twice); only the first files were loaded.');
    }
    cursor = nextCursor;
  }
}

export async function deleteFile(orgId, fileUuid) {
  await request(`${orgPath(orgId)}/account/files/${encodeURIComponent(fileUuid)}`, { method: 'DELETE' });
}
