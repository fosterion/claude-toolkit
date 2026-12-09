// Popup shell: tabs in the header + one view per feature, switched by the URL hash.
//
// To add a feature, create src/features/<name>/<name>.js exporting { id, title, icon, mount(rootElement) }
// and add it to FEATURES below. Views are mounted on first visit and kept while the popup is open.
// Anything that must outlive the popup (it closes on any click outside) belongs in the service
// worker: see src/background/.

import filesFeature from '../features/files/files.js';
import settingsFeature from '../features/settings/settings.js';
import { h, icon } from '../lib/dom.js';
import { ICONS } from '../lib/icons.js';
import { getSettings } from '../lib/settings.js';

const FEATURES = [filesFeature, settingsFeature];

const main = document.getElementById('main');
const tabs = document.getElementById('tabs');
const views = new Map(); // feature id -> view element
let defaultFeatureId = FEATURES[0].id;

document.getElementById('version').textContent = `v${chrome.runtime.getManifest().version}`;
document.getElementById('open-claude').append(icon(ICONS.external));

for (const feature of FEATURES) {
  tabs.append(
    h(
      'a',
      { href: `#${feature.id}`, class: 'tab', dataset: { feature: feature.id } },
      icon(feature.icon),
      h('span', {}, feature.title),
    ),
  );
}

function showCurrentFeature() {
  const id = location.hash.slice(1);
  const feature = FEATURES.find((f) => f.id === id);
  if (!feature) {
    location.replace(`#${defaultFeatureId}`); // fires hashchange
    return;
  }

  if (!views.has(id)) {
    const view = h('section', { class: `view view-${id}` });
    main.append(view);
    views.set(id, view);
    feature.mount(view);
  }
  for (const [viewId, view] of views) view.hidden = viewId !== id;
  for (const tab of tabs.children) {
    const active = tab.dataset.feature === id;
    tab.classList.toggle('active', active);
    if (active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
}

// Nothing works without an organization ID, so start on Settings until it is set.
const { orgId } = await getSettings();
if (!orgId) defaultFeatureId = settingsFeature.id;
window.addEventListener('hashchange', showCurrentFeature);
showCurrentFeature();
