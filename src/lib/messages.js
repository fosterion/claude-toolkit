// Popup → service worker commands. Handlers live in background/index.js.

export async function sendCommand(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response) throw new Error('The extension background did not respond.');
  if (!response.ok) throw new Error(response.error);
  return response.result;
}
