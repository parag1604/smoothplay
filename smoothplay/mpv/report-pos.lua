-- Prints the last playback position on exit so IINA can resume from there.
local last = nil
mp.observe_property("time-pos", "number", function(_, v) if v then last = v end end)
mp.register_event("shutdown", function()
    if last then io.stdout:write(string.format("SMOOTHPLAY_POS=%.3f\n", last)); io.stdout:flush() end
end)
