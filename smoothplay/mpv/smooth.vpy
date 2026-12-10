# Motion-compensated frame interpolation for mpv (SVP-style smoothing).
# mpv injects: video_in, container_fps, display_fps, video_in_dw, video_in_dh
import os
import vapoursynth as vs

core = vs.core
core.num_threads = os.cpu_count() or 8
core.max_cache_size = 2048  # MB

HERE = os.path.dirname(os.path.abspath(__file__))
if not hasattr(core, "mv"):
    core.std.LoadPlugin(os.path.join(HERE, "mvtools.dylib"))

# ---- tunables -------------------------------------------------------------
TARGET_FPS = 60          # fallback if mpv can't report the display rate
# Frames taller than this are downscaled before interpolation. The screen can't
# show more anyway, and full 4K is too heavy for real-time CPU motion search.
PROC_HEIGHT = int(os.environ.get("SMOOTH_PROC_HEIGHT", "1080"))
MAX_HEIGHT = int(os.environ.get("SMOOTH_MAX_HEIGHT", "4320"))  # pass through above this
# "fast" (BlockFPS) or "quality" (FlowFPS). smooth-hq.vpy sets the override.
QUALITY = globals().get("SMOOTH_QUALITY_OVERRIDE") or os.environ.get("SMOOTH_QUALITY", "fast")
# ---------------------------------------------------------------------------

clip = video_in
src_fps = container_fps if container_fps and container_fps > 0 else 23.976

try:
    disp = float(display_fps)
except Exception:
    disp = 0.0
dst_fps = disp if 47 <= disp <= 240 else TARGET_FPS
# Cap at 60: a 120 Hz ProMotion target doubles the work for little visible gain.
dst_fps = min(dst_fps, 60)

# Pass through if the source is already smooth or too large to process live.
if src_fps >= dst_fps * 0.9 or clip.height > MAX_HEIGHT:
    clip.set_output()
else:
    downscaled = bool(PROC_HEIGHT and clip.height > PROC_HEIGHT)
    if downscaled:
        w = int(round(clip.width * PROC_HEIGHT / clip.height / 2)) * 2
        clip = core.resize.Spline36(clip, w, PROC_HEIGHT)
    clip = core.std.AssumeFPS(clip, fpsnum=int(round(src_fps * 1000)), fpsden=1000)
    num, den = (60000, 1001) if abs(dst_fps - 59.94) < 0.05 else (int(round(dst_fps)), 1)

    # 4K sources (already downscaled) use big blocks too: on a fanless M2 the
    # 1080p/16px search only manages ~1.5x real-time, too close to the edge.
    big = downscaled or clip.width > 1920 or clip.height > 1080
    blk = int(os.environ.get("SMOOTH_BLK", 32 if big else 16))
    pel = 1 if blk >= 32 else 2
    pad = dict(hpad=blk, vpad=blk)

    # Motion search on 8 bits is ~2x cheaper; the output frames are still built
    # from the full-bit-depth source, so HDR keeps its 10-bit gradients.
    hbd = clip.format.bits_per_sample > 8
    search = core.resize.Point(clip, format=clip.format.replace(bits_per_sample=8),
                               dither_type="none") if hbd else clip
    sup_s = core.mv.Super(search, pel=pel, sharp=1, rfilter=4, **pad)
    sup = core.mv.Super(clip, pel=pel, sharp=1, levels=1, **pad) if hbd else sup_s
    ovl = int(os.environ.get("SMOOTH_OVERLAP", blk // 2))
    common = dict(blksize=blk, overlap=ovl, chroma=False, search=int(os.environ.get("SMOOTH_SEARCH", 3)),
                  searchparam=2, truemotion=True, dct=0)
    bv = core.mv.Analyse(sup_s, isb=True, **common)
    fv = core.mv.Analyse(sup_s, isb=False, **common)

    if QUALITY == "quality":
        bv = core.mv.Recalculate(sup_s, bv, blksize=blk // 2, overlap=blk // 4, thsad=100)
        fv = core.mv.Recalculate(sup_s, fv, blksize=blk // 2, overlap=blk // 4, thsad=100)
        clip = core.mv.FlowFPS(clip, sup, bv, fv, num=num, den=den, mask=2, ml=100)
    else:
        # mode=3: blend over/occluded areas; thscd keeps scene cuts sharp
        clip = core.mv.BlockFPS(clip, sup, bv, fv, num=num, den=den, mode=3,
                                thscd1=400, thscd2=100)
    clip.set_output()
