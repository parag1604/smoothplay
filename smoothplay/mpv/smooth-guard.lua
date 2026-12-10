-- SmoothPlay watchdog: if interpolation can't keep up (heavy scenes, a hot
-- fanless Mac), drop back to the source frame rate until video catches up,
-- then try smoothing again. Prevents audio drifting ahead with framedrop=no.
local MAX_LAG = 0.15   -- seconds video may trail audio before backing off
local RETRY_AFTER = 20 -- seconds at source fps before re-enabling

local spec, off_since, warmup_until = nil, nil, 0

-- With framedrop=no, mpv closes an A/V gap only very slowly, and rebuilding the
-- filter chain adds ~0.5 s of lag of its own. An exact zero-length seek to the
-- audio position resyncs both streams at once (a brief hitch, no skipped content).
local function resync()
    mp.commandv("seek", "0", "relative+exact")
end

local function smooth_entry()
    for _, f in ipairs(mp.get_property_native("vf") or {}) do
        if f.label == "smooth" then return f end
    end
end

mp.register_event("file-loaded", function()
    off_since, warmup_until = nil, mp.get_time() + 3
    if smooth_entry() then spec = mp.get_property("vf") end
end)
-- a seek resets sync; give the filter a moment before judging it
mp.register_event("seek", function() warmup_until = mp.get_time() + 3 end)

mp.add_periodic_timer(0.5, function()
    if not spec or mp.get_property_bool("pause") then return end
    local now = mp.get_time()
    if off_since then
        if now - off_since >= RETRY_AFTER then
            off_since, warmup_until = nil, now + 3
            mp.set_property("vf", spec)
            resync()
            mp.osd_message("Smoothing resumed", 1.5)
        end
    elseif now > warmup_until and smooth_entry() then
        local lag = mp.get_property_number("avsync") or 0
        if lag > MAX_LAG then
            off_since = now
            mp.command("no-osd vf remove @smooth")
            resync()
            mp.osd_message("Smoothing paused — CPU can't keep up", 2)
            mp.msg.info(string.format("backing off: video %.2fs behind", lag))
        end
    end
end)

-- If the user turns smoothing off/on by hand (Ctrl+i), respect that.
mp.observe_property("vf", "native", function(_, list)
    if off_since then return end
    local has = false
    for _, f in ipairs(list or {}) do if f.label == "smooth" then has = true end end
    if has then spec = mp.get_property("vf") end
    if not has and spec and not off_since then spec = nil end
end)
