// SoftDark background: fetches cross-origin style sheets for the content script
// (pages cannot read their rules), and handles the per-site keyboard toggle.
const DEFAULTS = { enabled: true, when: "always", dimImages: true, disabledSites: [] };

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== "softdark-fetch-css") return;
  fetch(msg.url, { credentials: "omit", cache: "force-cache" })
    .then((r) => (r.ok ? r.text() : null))
    .then((text) => reply({ text }))
    .catch(() => reply({ text: null }));
  return true; // async reply
});

async function toggleSite(tab) {
  if (!tab || !tab.url) return;
  let host;
  try { host = new URL(tab.url).hostname; } catch (_) { return; }
  if (!host) return;
  const s = await chrome.storage.sync.get(DEFAULTS);
  const set = new Set(s.disabledSites);
  if (set.has(host)) set.delete(host); else set.add(host);
  await chrome.storage.sync.set({ disabledSites: [...set] });
}

chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== "toggle-site") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  toggleSite(tab);
});
