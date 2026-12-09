// "Uploaded files" view. The list and the delete job live in the service worker
// (background/files-service.js): this view renders their state from chrome.storage.session and
// sends commands, so closing the popup never interrupts anything.

import { h, icon } from '../../lib/dom.js';
import { isJobActive, onFilesStateChanged, readFilesState } from '../../lib/files-state.js';
import { formatAge, formatBytes, formatDate, formatDateTime, plural } from '../../lib/format.js';
import { ICONS } from '../../lib/icons.js';
import { sendCommand } from '../../lib/messages.js';
import { getSettings, onSettingsChanged } from '../../lib/settings.js';

// Reopening the popup refreshes a list older than this.
const STALE_AFTER_MS = 60_000;

const LOCATION_FILTERS = [
  { value: 'all', label: 'Any location' },
  { value: 'none', label: 'Not in any chat or project' },
  { value: 'chats', label: 'In chats' },
  { value: 'project', label: 'In a project' },
];

const byTimestamp = (iso) => Date.parse(iso) || 0;
const SORTS = {
  file_name: {
    defaultDir: 'asc',
    compare: (a, b) => a.file_name.localeCompare(b.file_name, undefined, { numeric: true, sensitivity: 'base' }),
  },
  size_bytes: { defaultDir: 'desc', compare: (a, b) => a.size_bytes - b.size_bytes },
  created_at: { defaultDir: 'desc', compare: (a, b) => byTimestamp(a.created_at) - byTimestamp(b.created_at) },
};

function describeLocation(file) {
  const parts = [];
  if (file.chats > 0) parts.push(plural(file.chats, 'chat'));
  if (file.project) parts.push(file.project);
  return parts.join(' · ');
}

function matchesLocation(file, filter) {
  switch (filter) {
    case 'none':
      return !file.project && file.chats === 0;
    case 'chats':
      return file.chats > 0;
    case 'project':
      return Boolean(file.project);
    default:
      return true;
  }
}

const sumBytes = (files) => files.reduce((total, file) => total + file.size_bytes, 0);

function createBanner() {
  const text = h('span', { class: 'banner-text' });
  const actions = h('span', { class: 'banner-actions' });
  const el = h('div', { class: 'banner', hidden: true }, text, actions);
  return {
    el,
    show(kind, message, buttons = []) {
      el.className = `banner banner-${kind}`;
      el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
      text.textContent = message;
      actions.replaceChildren(...buttons);
      el.hidden = false;
    },
    hide() {
      el.hidden = true;
    },
  };
}

function mount(root) {
  const ui = {
    orgId: '',
    files: null, // state from the service worker
    job: null,
    selected: new Set(), // file_uuid; always a subset of the visible files
    failuresShown: new Set(),
    query: '',
    location: 'all',
    surface: 'all',
    sort: { key: 'created_at', dir: 'desc' },
    anchorIndex: null, // last clicked row, for Shift+click ranges
    confirming: false,
  };
  let visible = []; // filtered + sorted files
  const rows = new Map(); // file_uuid -> { tr, checkbox, nameCell, errorEl }

  const currentItems = () => (ui.files && ui.files.orgId === ui.orgId ? ui.files.items : []);
  const currentFailures = () => (ui.job && ui.job.orgId === ui.orgId ? ui.job.failures : {});

  // --- Elements --------------------------------------------------------------------------------

  const searchInput = h('input', {
    type: 'search',
    class: 'input input-search',
    placeholder: 'Filter by name…',
    'aria-label': 'Filter by name',
  });
  const locationSelect = h(
    'select',
    { class: 'input', 'aria-label': 'Filter by location' },
    LOCATION_FILTERS.map(({ value, label }) => h('option', { value }, label)),
  );
  const surfaceSelect = h('select', { class: 'input', 'aria-label': 'Filter by surface', hidden: true });
  const reloadButton = h(
    'button',
    { type: 'button', class: 'btn btn-icon', title: 'Reload the list', 'aria-label': 'Reload the list', onClick: load },
    icon(ICONS.refresh),
  );

  const loadBanner = createBanner();
  const commandBanner = createBanner();
  const jobBanner = createBanner();

  const progressBar = h('div', { class: 'progress-bar' });
  const progressText = h('span', { class: 'progress-text' });
  const stopButton = h(
    'button',
    { type: 'button', class: 'btn btn-small', onClick: () => runCommand('files/stop') },
    'Stop',
  );
  const jobPanel = h(
    'div',
    { class: 'progress', hidden: true },
    h('div', { class: 'progress-track' }, progressBar),
    progressText,
    stopButton,
  );

  const headerCheckbox = h('input', { type: 'checkbox', 'aria-label': 'Select all shown files' });
  const sortHeaders = {};
  const sortHeader = (key, label, className) => {
    const indicator = h('span', { class: 'sort-indicator', 'aria-hidden': 'true' });
    const th = h(
      'th',
      { class: className, scope: 'col' },
      h('button', { type: 'button', class: 'sort-button', onClick: () => setSort(key) }, label, indicator),
    );
    sortHeaders[key] = { th, indicator };
    return th;
  };
  const tbody = h('tbody');
  const table = h(
    'table',
    { class: 'file-table' },
    h(
      'thead',
      {},
      h(
        'tr',
        {},
        h('th', { class: 'col-check', scope: 'col' }, headerCheckbox),
        sortHeader('file_name', 'Name', 'col-name'),
        sortHeader('size_bytes', 'Size', 'col-size'),
        sortHeader('created_at', 'Uploaded', 'col-date'),
        h('th', { class: 'col-location', scope: 'col' }, 'Location'),
      ),
    ),
    tbody,
  );
  const emptyState = h('div', { class: 'empty-state', hidden: true });

  const statusLine = h('span', { class: 'status-line muted' });
  const selectionInfo = h('span', { class: 'selection-info muted' });
  const deleteLabel = h('span', {}, 'Delete');
  const deleteButton = h(
    'button',
    { type: 'button', class: 'btn btn-danger', disabled: true, onClick: askToConfirm },
    icon(ICONS.trash),
    deleteLabel,
  );
  const footerMain = h('div', { class: 'footer-row' }, statusLine, h('div', { class: 'spacer' }), selectionInfo, deleteButton);

  const confirmText = h('span', { class: 'confirm-text' });
  const confirmButton = h('button', { type: 'button', class: 'btn btn-danger', onClick: startDelete }, 'Delete');
  const footerConfirm = h(
    'div',
    { class: 'footer-row footer-confirm', hidden: true },
    confirmText,
    h('div', { class: 'spacer' }),
    h('button', { type: 'button', class: 'btn', onClick: cancelConfirm }, 'Cancel'),
    confirmButton,
  );

  root.append(
    h('div', { class: 'toolbar' }, searchInput, locationSelect, surfaceSelect, h('div', { class: 'spacer' }), reloadButton),
    loadBanner.el,
    commandBanner.el,
    jobBanner.el,
    jobPanel,
    h('div', { class: 'table-wrap' }, table, emptyState),
    h('footer', { class: 'view-footer' }, footerMain, footerConfirm),
  );

  searchInput.addEventListener('input', () => {
    ui.query = searchInput.value.trim().toLowerCase();
    applyView();
  });
  locationSelect.addEventListener('change', () => {
    ui.location = locationSelect.value;
    applyView();
  });
  surfaceSelect.addEventListener('change', () => {
    ui.surface = surfaceSelect.value;
    applyView();
  });
  headerCheckbox.addEventListener('change', () => {
    for (const file of visible) setChecked(file.file_uuid, headerCheckbox.checked);
    ui.anchorIndex = null;
    updateControls();
  });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && ui.confirming) {
      event.preventDefault();
      cancelConfirm();
    }
  });

  // --- Rendering -------------------------------------------------------------------------------

  function applyView() {
    const { query, location, surface, sort } = ui;
    visible = currentItems().filter(
      (file) =>
        (!query || file.file_name.toLowerCase().includes(query)) &&
        matchesLocation(file, location) &&
        (surface === 'all' || file.surface === surface),
    );
    const { compare } = SORTS[sort.key];
    visible.sort(sort.dir === 'asc' ? compare : (a, b) => compare(b, a));

    // Only what is shown can be selected, so a filter never hides files that are about to be deleted.
    const shown = new Set(visible.map((file) => file.file_uuid));
    for (const id of ui.selected) if (!shown.has(id)) ui.selected.delete(id);
    ui.anchorIndex = null;

    renderRows();
    updateControls();
  }

  function renderRows() {
    rows.clear();
    ui.failuresShown.clear();
    const fragment = document.createDocumentFragment();
    for (const file of visible) fragment.append(buildRow(file));
    tbody.replaceChildren(fragment);

    for (const [key, { th, indicator }] of Object.entries(sortHeaders)) {
      const active = ui.sort.key === key;
      const ascending = ui.sort.dir === 'asc';
      indicator.textContent = active ? (ascending ? '▲' : '▼') : '';
      th.setAttribute('aria-sort', active ? (ascending ? 'ascending' : 'descending') : 'none');
    }
  }

  function buildRow(file) {
    const id = file.file_uuid;
    const selected = ui.selected.has(id);
    const location = describeLocation(file);
    const checkbox = h('input', { type: 'checkbox', checked: selected, 'aria-label': `Select ${file.file_name}` });
    const nameCell = h(
      'td',
      { class: 'col-name' },
      h('div', { class: 'file-name', title: file.file_name }, file.file_name || '(unnamed)'),
      file.mime_type ? h('div', { class: 'file-meta muted' }, file.mime_type) : null,
    );
    const tr = h(
      'tr',
      { class: selected ? 'selected' : null },
      h('td', { class: 'col-check' }, checkbox),
      nameCell,
      h('td', { class: 'col-size' }, formatBytes(file.size_bytes)),
      h('td', { class: 'col-date', title: formatDateTime(file.created_at) }, formatDate(file.created_at)),
      h('td', { class: location ? 'col-location' : 'col-location muted', title: location || null }, location || 'Not attached'),
    );
    // Keep Shift+click from selecting text.
    tr.addEventListener('mousedown', (event) => {
      if (event.shiftKey) event.preventDefault();
    });
    tr.addEventListener('click', (event) => {
      if (event.target !== checkbox) checkbox.checked = !checkbox.checked;
      selectRow(file, checkbox.checked, event.shiftKey);
    });

    const row = { tr, checkbox, nameCell, errorEl: null };
    rows.set(id, row);
    const failure = currentFailures()[id];
    if (failure) {
      showRowFailure(row, failure);
      ui.failuresShown.add(id);
    }
    return tr;
  }

  function removeRow(id) {
    const index = visible.findIndex((file) => file.file_uuid === id);
    if (index !== -1) visible.splice(index, 1);
    rows.get(id)?.tr.remove();
    rows.delete(id);
    ui.selected.delete(id);
    ui.failuresShown.delete(id);
    ui.anchorIndex = null;
  }

  function showRowFailure(row, message) {
    row.tr.classList.add('row-failed');
    if (row.errorEl?.textContent === message) return;
    row.errorEl?.remove();
    row.errorEl = h('div', { class: 'row-error' }, message);
    row.nameCell.append(row.errorEl);
  }

  function syncFailures() {
    const failures = currentFailures();
    for (const id of ui.failuresShown) {
      if (id in failures) continue;
      const row = rows.get(id);
      if (row) {
        row.tr.classList.remove('row-failed');
        row.errorEl?.remove();
        row.errorEl = null;
      }
      ui.failuresShown.delete(id);
    }
    for (const [id, message] of Object.entries(failures)) {
      const row = rows.get(id);
      if (!row) continue;
      showRowFailure(row, message);
      ui.failuresShown.add(id);
    }
  }

  function updateSurfaceOptions() {
    const surfaces = new Set(currentItems().map((file) => file.surface).filter(Boolean));
    if (ui.surface !== 'all') surfaces.add(ui.surface);
    surfaceSelect.replaceChildren(
      h('option', { value: 'all' }, 'Any surface'),
      ...[...surfaces].sort().map((surface) => h('option', { value: surface }, surface)),
    );
    surfaceSelect.value = ui.surface;
    // A single surface is not worth a filter.
    surfaceSelect.hidden = surfaces.size < 2 && ui.surface === 'all';
  }

  function updateControls() {
    const busy = isJobActive(ui.job);
    const count = ui.selected.size;
    const selectedBytes = sumBytes(visible.filter((file) => ui.selected.has(file.file_uuid)));

    headerCheckbox.checked = count > 0 && count === visible.length;
    headerCheckbox.indeterminate = count > 0 && count < visible.length;
    headerCheckbox.disabled = visible.length === 0;
    selectionInfo.textContent = count > 0 ? `${count} selected · ${formatBytes(selectedBytes)}` : '';
    deleteLabel.textContent = count > 0 ? `Delete ${plural(count, 'file')}` : 'Delete';
    deleteButton.disabled = busy || count === 0;
    deleteButton.title = busy ? 'Wait until the current deletion finishes' : '';

    if (ui.confirming && (busy || count === 0)) ui.confirming = false;
    footerMain.hidden = ui.confirming;
    footerConfirm.hidden = !ui.confirming;
    confirmText.textContent = `Delete ${plural(count, 'file')} (${formatBytes(selectedBytes)}) from claude.ai? This cannot be undone.`;

    const loading = ui.files?.orgId === ui.orgId && ui.files.status === 'loading';
    reloadButton.disabled = !ui.orgId || loading;
    reloadButton.classList.toggle('is-loading', loading);

    updateEmptyState();
    updateStatusLine();
  }

  function updateEmptyState() {
    const files = ui.files?.orgId === ui.orgId ? ui.files : null;
    let message = null;
    if (!ui.orgId) {
      message = ['Set your organization ID in ', h('a', { href: '#settings' }, 'Settings'), ' to get started.'];
    } else if (visible.length === 0) {
      if (!files || files.status === 'idle' || files.status === 'loading') message = 'Loading files…';
      else if (files.items.length > 0) message = 'No files match the filters.';
      else if (files.status === 'error') message = 'No files loaded.';
      else message = 'No uploaded files.';
    }
    table.hidden = message !== null;
    emptyState.hidden = message === null;
    emptyState.replaceChildren(...[message ?? []].flat());
  }

  function updateStatusLine() {
    const files = ui.files?.orgId === ui.orgId ? ui.files : null;
    if (!ui.orgId || !files) {
      statusLine.textContent = '';
      return;
    }
    const items = files.items;
    const parts = [];
    if (items.length > 0 || files.status === 'ready') {
      parts.push(visible.length === items.length ? plural(items.length, 'file') : `${visible.length} of ${plural(items.length, 'file')}`);
      parts.push(formatBytes(sumBytes(items)));
    }
    if (files.status === 'loading') parts.push(files.loadedAt ? 'refreshing…' : `loading… ${files.loaded}`);
    else if (files.loadedAt) parts.push(`updated ${formatAge(Date.now() - files.loadedAt)}`);
    statusLine.textContent = parts.join(' · ');
  }

  function renderLoadError() {
    const files = ui.files?.orgId === ui.orgId ? ui.files : null;
    if (files?.status === 'error') loadBanner.show('error', `Couldn't load the file list: ${files.error}.`);
    else loadBanner.hide();
  }

  function renderJob() {
    const { job } = ui;
    const active = isJobActive(job);
    const failed = job ? Object.keys(job.failures).length : 0;

    jobPanel.hidden = !active;
    if (active) {
      progressBar.style.width = `${(job.processed / job.total) * 100}%`;
      progressText.textContent = `Deleting… ${job.processed} / ${job.total}${failed ? ` · ${failed} failed` : ''}`;
      stopButton.disabled = job.status === 'stopping';
      stopButton.textContent = job.status === 'stopping' ? 'Stopping…' : 'Stop';
      jobBanner.hide();
      return;
    }

    // Nothing running: the result (if any) is shown here, so the badge has done its job.
    chrome.action.setBadgeText({ text: '' });
    if (!job) {
      jobBanner.hide();
      return;
    }
    const parts = [];
    let kind = 'error';
    if (job.status === 'done' && failed === 0) {
      parts.push(`Deleted ${plural(job.deleted, 'file')}.`);
      kind = 'success';
    } else {
      if (job.status === 'stopped') parts.push('Stopped.');
      if (job.status === 'failed') parts.push(`Stopped early: ${job.error}.`);
      if (job.status === 'interrupted') parts.push('Interrupted because the browser or the extension restarted.');
      parts.push(`Deleted ${job.deleted} of ${plural(job.total, 'file')}.`);
      if (failed > 0) parts.push(`${failed} failed, see the highlighted rows.`);
      else if (job.status === 'stopped') kind = 'info';
    }
    const buttons = [];
    if (Object.keys(currentFailures()).some((id) => rows.has(id))) {
      buttons.push(h('button', { type: 'button', class: 'btn btn-small', onClick: selectFailed }, 'Select failed'));
    }
    buttons.push(
      h(
        'button',
        { type: 'button', class: 'btn btn-small btn-ghost', title: 'Dismiss', 'aria-label': 'Dismiss', onClick: () => runCommand('files/dismissJob') },
        '✕',
      ),
    );
    jobBanner.show(kind, parts.join(' '), buttons);
  }

  // --- State from the service worker -----------------------------------------------------------

  function setFiles(next) {
    const previous = ui.files;
    ui.files = next;
    const sameList = previous && next && previous.orgId === next.orgId && previous.revision === next.revision;
    if (sameList) {
      // Same list with deleted files taken out: drop their rows instead of re-rendering everything.
      const ids = new Set(next.items.map((file) => file.file_uuid));
      for (const file of previous.items) if (!ids.has(file.file_uuid)) removeRow(file.file_uuid);
      updateControls();
    } else {
      updateSurfaceOptions();
      applyView();
    }
    renderLoadError();
  }

  function setJob(next) {
    ui.job = next;
    syncFailures();
    renderJob();
    updateControls();
  }

  // --- Actions ---------------------------------------------------------------------------------

  async function runCommand(type, payload) {
    commandBanner.hide();
    try {
      return await sendCommand(type, payload);
    } catch (error) {
      commandBanner.show('error', error.message);
      return undefined;
    }
  }

  function load() {
    if (ui.orgId) runCommand('files/load');
  }

  function shouldLoad() {
    const files = ui.files;
    if (!ui.orgId) return false;
    if (!files || files.orgId !== ui.orgId) return true;
    if (files.status === 'loading' || isJobActive(ui.job)) return false;
    return files.status !== 'ready' || Date.now() - (files.loadedAt ?? 0) > STALE_AFTER_MS;
  }

  function setChecked(id, checked) {
    if (checked) ui.selected.add(id);
    else ui.selected.delete(id);
    const row = rows.get(id);
    if (row) {
      row.checkbox.checked = checked;
      row.tr.classList.toggle('selected', checked);
    }
  }

  function selectRow(file, checked, extendRange) {
    const index = visible.indexOf(file);
    if (extendRange && ui.anchorIndex !== null && ui.anchorIndex < visible.length) {
      const [from, to] = index < ui.anchorIndex ? [index, ui.anchorIndex] : [ui.anchorIndex, index];
      for (let i = from; i <= to; i++) setChecked(visible[i].file_uuid, checked);
    } else {
      setChecked(file.file_uuid, checked);
    }
    ui.anchorIndex = index;
    updateControls();
  }

  function selectFailed() {
    for (const id of Object.keys(currentFailures())) if (rows.has(id)) setChecked(id, true);
    updateControls();
  }

  function setSort(key) {
    ui.sort =
      ui.sort.key === key ? { key, dir: ui.sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: SORTS[key].defaultDir };
    applyView();
  }

  function askToConfirm() {
    ui.confirming = true;
    updateControls();
    confirmButton.focus();
  }

  function cancelConfirm() {
    ui.confirming = false;
    updateControls();
    deleteButton.focus();
  }

  async function startDelete() {
    const ids = visible.filter((file) => ui.selected.has(file.file_uuid)).map((file) => file.file_uuid);
    ui.confirming = false;
    updateControls();
    if (await runCommand('files/delete', { ids })) {
      for (const id of ids) setChecked(id, false);
      updateControls();
    }
  }

  // --- Init ------------------------------------------------------------------------------------

  Promise.all([getSettings(), readFilesState()]).then(([{ orgId }, { files, job }]) => {
    ui.orgId = orgId;
    setFiles(files);
    setJob(job);

    onFilesStateChanged((patch) => {
      if ('files' in patch) setFiles(patch.files);
      if ('job' in patch) setJob(patch.job);
    });
    onSettingsChanged(({ orgId: nextOrgId }) => {
      if (nextOrgId === undefined || nextOrgId === ui.orgId) return;
      ui.orgId = nextOrgId;
      ui.selected.clear();
      updateSurfaceOptions();
      applyView();
      renderLoadError();
      syncFailures();
      if (shouldLoad()) load();
    });

    // Wakes the service worker, which marks work cut short by a browser restart as interrupted.
    sendCommand('ping').catch(() => {});
    if (shouldLoad()) load();
  });
}

export default {
  id: 'files',
  title: 'Files',
  icon: ICONS.files,
  mount,
};
