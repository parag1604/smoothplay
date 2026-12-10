const DEFAULTS = { enabled: true, audioSync: true, showStats: false, mode: 0, upscale: "quality" };
const $ = (id) => document.getElementById(id);

chrome.storage.sync.get(DEFAULTS, (s) => {
  for (const k of ["enabled", "audioSync", "showStats"]) {
    $(k).checked = s[k];
    $(k).onchange = () => {
      chrome.storage.sync.set({ [k]: $(k).checked });
      if (k === "enabled") chrome.action.setBadgeText({ text: $(k).checked ? "" : "off" });
    };
  }
  $("mode").value = String(s.mode);
  $("mode").onchange = () => chrome.storage.sync.set({ mode: +$("mode").value });
  $("upscale").value = s.upscale;
  $("upscale").onchange = () => chrome.storage.sync.set({ upscale: $("upscale").value });
});

async function refresh() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let text = "No playing video on this page.";
  try {
    const r = tab && await chrome.tabs.sendMessage(tab.id, { type: "smoothplay-status" });
    if (r) {
      text = `State: ${r.state}\n` +
        (r.srcFps ? `Source: ${r.srcFps.toFixed(2)} fps\n` : "") +
        (r.size ? `Video: ${r.size[0]}×${r.size[1]}` + (r.upscaled ? ` → ${r.upscaled[0]}×${r.upscaled[1]} (${r.upscaled[2] === "fsr" ? "FSR" : "AI"})` : "") +
          `\nGPU: ${r.meMs.toFixed(1)} ms/frame` : "") + (r.upFailed ? `\nUpscaling unavailable: ${r.upFailed}` : "");
    }
  } catch (_) { /* page without the content script (e.g. browser pages) */ }
  $("status").textContent = text;
}
refresh();
setInterval(refresh, 1000);
