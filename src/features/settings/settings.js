// Settings: the claude.ai organization every request is made for.

import { h } from '../../lib/dom.js';
import { ICONS } from '../../lib/icons.js';
import { sendCommand } from '../../lib/messages.js';
import { extractUuid, getSettings, updateSettings } from '../../lib/settings.js';

function mount(root) {
  const input = h('input', {
    id: 'org-id',
    class: 'input input-mono',
    placeholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
    spellcheck: false,
    autocomplete: 'off',
  });
  const detectButton = h('button', { type: 'button', class: 'btn', onClick: detect }, 'Detect');
  const form = h(
    'form',
    {
      class: 'field-row',
      onSubmit: (event) => {
        event.preventDefault();
        save(input.value);
      },
    },
    input,
    h('button', { type: 'submit', class: 'btn btn-primary' }, 'Save'),
    detectButton,
  );
  const status = h('p', { class: 'field-status', role: 'status' });
  const orgList = h('ul', { class: 'org-list', hidden: true });

  root.append(
    h(
      'section',
      { class: 'card' },
      h('h2', {}, 'Organization'),
      h(
        'p',
        { class: 'muted' },
        'Requests are made for this claude.ai organization. Click Detect while signed in to claude.ai, ' +
          'or copy the ID from DevTools → Network: it is the UUID in request URLs like ',
        h('code', {}, 'claude.ai/api/organizations/<id>/…'),
        '. Pasting a whole URL works too.',
      ),
      h('label', { class: 'label', for: 'org-id' }, 'Organization ID'),
      form,
      status,
      orgList,
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', {}, 'How it works'),
      h(
        'ul',
        { class: 'plain-list muted' },
        h(
          'li',
          {},
          'Requests run inside an open claude.ai tab with your existing session, like the web app’s own requests. ' +
            'If no claude.ai tab is open, one is opened in the background.',
        ),
        h(
          'li',
          {},
          'Deletion runs in the background: you can close this popup, and the toolbar badge shows how many files are left.',
        ),
        h('li', {}, 'Nothing is sent anywhere except claude.ai. Settings are stored locally in this browser.'),
        h('li', {}, 'claude.ai’s web API is undocumented and may change at any time.'),
      ),
    ),
  );

  getSettings().then(({ orgId }) => {
    if (!input.value) input.value = orgId;
  });

  function setStatus(kind, text) {
    status.className = `field-status is-${kind}`;
    status.textContent = text;
  }

  async function save(raw) {
    const orgId = extractUuid(raw);
    if (!orgId) {
      setStatus('error', 'That doesn’t look like an organization ID (expected a UUID).');
      input.focus();
      return false;
    }
    input.value = orgId;
    await updateSettings({ orgId });
    setStatus('success', 'Saved.');
    return true;
  }

  async function detect() {
    detectButton.disabled = true;
    orgList.hidden = true;
    setStatus('info', 'Asking claude.ai…');
    try {
      const orgs = await sendCommand('orgs/list');
      if (orgs.length === 0) {
        setStatus('error', 'No organizations found for the signed-in account.');
      } else if (orgs.length === 1) {
        await save(orgs[0].uuid);
        setStatus('success', `Detected and saved: ${orgs[0].name || orgs[0].uuid}.`);
      } else {
        showOrgChoice(orgs);
      }
    } catch (error) {
      setStatus('error', `Detection failed: ${error.message}`);
    } finally {
      detectButton.disabled = false;
    }
  }

  function showOrgChoice(orgs) {
    setStatus('info', 'Your account belongs to several organizations. Pick one:');
    orgList.replaceChildren(
      ...orgs.map((org) => {
        const isCurrent = org.uuid === extractUuid(input.value);
        return h(
          'li',
          {},
          h('div', {}, h('div', {}, org.name || 'Unnamed organization'), h('code', { class: 'muted' }, org.uuid)),
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small',
              disabled: isCurrent,
              onClick: async () => {
                if (await save(org.uuid)) {
                  orgList.hidden = true;
                  setStatus('success', `Saved: ${org.name || org.uuid}.`);
                }
              },
            },
            isCurrent ? 'Current' : 'Use',
          ),
        );
      }),
    );
    orgList.hidden = false;
  }
}

export default {
  id: 'settings',
  title: 'Settings',
  icon: ICONS.settings,
  placement: 'bottom',
  mount,
};
