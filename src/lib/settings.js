// Extension settings, stored in chrome.storage.local (never synced or sent anywhere).

const DEFAULTS = Object.freeze({
  orgId: '',
});

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const UUID_RE = new RegExp(`^${UUID_PATTERN}$`, 'i');

/**
 * Pulls an organization ID out of whatever the user pasted: a bare UUID or a whole
 * request URL such as https://claude.ai/api/organizations/<id>/account/files?limit=50.
 */
export function extractUuid(text) {
  const value = String(text ?? '');
  const fromUrl = value.match(new RegExp(`organizations/(${UUID_PATTERN})`, 'i'))?.[1];
  const anywhere = value.match(new RegExp(UUID_PATTERN, 'i'))?.[0];
  return (fromUrl ?? anywhere)?.toLowerCase() ?? null;
}

export async function getSettings() {
  return chrome.storage.local.get(DEFAULTS);
}

export async function updateSettings(patch) {
  await chrome.storage.local.set(patch);
}

/** Calls `callback` with the changed settings keys. Returns an unsubscribe function. */
export function onSettingsChanged(callback) {
  const listener = (changes, area) => {
    if (area !== 'local') return;
    const patch = {};
    for (const key of Object.keys(DEFAULTS)) {
      if (key in changes) patch[key] = changes[key].newValue ?? DEFAULTS[key];
    }
    if (Object.keys(patch).length > 0) callback(patch);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
