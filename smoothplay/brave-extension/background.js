// Keyboard shortcut (Alt+Shift+S by default): toggle smoothing everywhere.
chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== "toggle-smoothing") return;
  const { enabled = true } = await chrome.storage.sync.get("enabled");
  await chrome.storage.sync.set({ enabled: !enabled });
  chrome.action.setBadgeText({ text: enabled ? "off" : "" });
});

chrome.runtime.onInstalled.addListener(async () => {
  const { enabled = true } = await chrome.storage.sync.get("enabled");
  chrome.action.setBadgeText({ text: enabled ? "" : "off" });
});

// Cross-origin videos: the content script reloads such a video in CORS mode.
// For servers that do not send Access-Control-Allow-Origin, add it to the
// responses from that host for this browser session, so frames can be read.
const corsHosts = new Map(); // host -> rule id
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== "smoothplay-allow-cors") return;
  let host;
  try { host = new URL(msg.url).hostname; } catch (_) { reply({ ok: false }); return; }
  if (!chrome.declarativeNetRequest) { reply({ ok: false, why: "no declarativeNetRequest API" }); return; }
  let id = corsHosts.get(host);
  if (!id) { id = 1000 + corsHosts.size; corsHosts.set(host, id); }
  chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [{
      id, priority: 1,
      action: { type: "modifyHeaders", responseHeaders: [{ header: "access-control-allow-origin", operation: "set", value: "*" }] },
      condition: { requestDomains: [host], resourceTypes: ["media", "xmlhttprequest", "other"] },
    }],
  }).then(async () => {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    reply({ ok: true, host, rules: rules.length });
  }, (e) => { console.warn("SmoothPlay: header rule failed", e); reply({ ok: false, why: String(e && e.message || e) }); });
  return true; // async reply
});
