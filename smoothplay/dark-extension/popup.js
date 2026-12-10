const DEFAULTS = { enabled: true, when: "always", dimImages: true, disabledSites: [] };
const $ = (id) => document.getElementById(id);
let settings = DEFAULTS, host = null;

function render() {
  $("site").textContent = !host ? "No website in this tab"
    : settings.disabledSites.includes(host) ? `Turn on for ${host}` : `Turn off for ${host}`;
  $("site").disabled = !host;
}

chrome.storage.sync.get(DEFAULTS, async (s) => {
  settings = s;
  for (const k of ["enabled", "dimImages"]) {
    $(k).checked = s[k];
    $(k).onchange = () => chrome.storage.sync.set({ [k]: $(k).checked });
  }
  $("when").value = s.when;
  $("when").onchange = () => chrome.storage.sync.set({ when: $("when").value });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try { host = new URL(tab.url).hostname || null; } catch (_) { host = null; }
  render();
});
chrome.storage.onChanged.addListener((ch) => { for (const k in ch) settings[k] = ch[k].newValue; render(); refresh(); });

$("site").onclick = () => {
  const set = new Set(settings.disabledSites);
  if (set.has(host)) set.delete(host); else set.add(host);
  chrome.storage.sync.set({ disabledSites: [...set] });
};

const LABEL = { dark: "dark theme on", "native-dark": "page is already dark — left alone",
  disabled: "off for this page", provisional: "checking page…", off: "off" };
async function refresh() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let text = "Not available on this page.";
  try {
    const r = tab && await chrome.tabs.sendMessage(tab.id, { type: "softdark-status" });
    if (r) text = `State: ${LABEL[r.state] || r.state}` + (r.state === "dark" ? `\nRules rewritten: ${r.rules}  (${r.buildMs} ms)` : "") +
      (r.pageL !== null && r.pageL !== undefined ? `\nPage brightness: ${Math.round(r.pageL * 100)}%` : "");
  } catch (_) { /* no content script here */ }
  $("status").textContent = text;
}
refresh();
setInterval(refresh, 1500);
