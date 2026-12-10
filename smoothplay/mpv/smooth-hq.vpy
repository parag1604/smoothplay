# Same as smooth.vpy but with the slower, higher-quality FlowFPS path.
import os
SMOOTH_QUALITY_OVERRIDE = "quality"
_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "smooth.vpy")
__file__ = _path
exec(compile(open(_path).read(), _path, "exec"))
