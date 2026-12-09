"""Config defaults and binding to the plugin settings schema.

config_schema keys are flat leaf names under plugins.entries.<id>.settings
(website/docs/developer-guide/plugins/index.md:809). ctx.get_config reads
them; a missing or broken read falls back to the default.
"""

DEFAULTS = {
    "capture_enabled": True,
    "retention_requests": 500,
    "retention_days": 7,
    "max_request_bytes": 1048576,
    "max_total_bytes": 524288000,
    "redact_enabled": True,
    "refetch_busy_ms": 5000,
}


def load_config(ctx=None):
    """Return the effective config dict, defaults filled in."""
    config = dict(DEFAULTS)
    if ctx is None:
        return config
    for key, default in DEFAULTS.items():
        try:
            value = ctx.get_config(key, default)
        except Exception:
            value = default
        if value is not None:
            config[key] = value
    return config