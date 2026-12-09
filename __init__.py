"""Context Monitor plugin: show exactly what Hermes sends to the model.

register(ctx) wires the observer hooks, the SQLite store, and the worker
thread. Relative imports per docs/DESIGN.md: the loader builds this module
with submodule_search_locations, so the subpackage imports relatively.
"""

PLUGIN_NAME = "hermes-context-monitor"

# Every hook the plugin registers. plugin.yaml provides_hooks lists the same
# eight names; validate fails on a hook registered but undeclared.
HOOKS = (
    ("pre_api_request", "on_pre_api_request"),
    ("post_api_request", "on_post_api_request"),
    ("api_request_error", "on_api_request_error"),
    ("pre_auxiliary_call", "on_pre_auxiliary_call"),
    ("post_auxiliary_call", "on_post_auxiliary_call"),
    ("subagent_start", "on_subagent_start"),
    ("subagent_stop", "on_subagent_stop"),
    ("post_compaction", "on_post_compaction"),
)


def register(ctx):
    """Wire hooks, storage, and the worker thread. Returns None."""
    # Imports stay inside register(): the Hermes loader imports this file as a
    # package module, while tests and tooling import it standalone by path.
    from .context_monitor.capture import CaptureSink
    from .context_monitor.config import load_config

    config = load_config(ctx)
    if not config.get("capture_enabled", True):
        return None
    store = _open_store(config)
    sink = CaptureSink(store, redact_enabled=bool(config.get("redact_enabled", True)))
    for hook_name, method_name in HOOKS:
        ctx.register_hook(hook_name, getattr(sink, method_name))
    sink.start()
    return None


def _open_store(config):
    """Open the plugin store through the public storage API.

    plugins.plugin_storage is on the public API allow-list
    (hermes_cli/data/plugin_api.json). The writer connection comes from
    plugin_db(); readers resolve the same path per profile switch.
    """
    from plugins.plugin_storage import plugin_data_dir, plugin_db
    from .context_monitor.store import Store

    db_path = plugin_data_dir(PLUGIN_NAME) / "context.db"
    connection = plugin_db(PLUGIN_NAME, "context.db")
    return Store(
        db_path=db_path,
        connection=connection,
        retention_requests=config.get("retention_requests", 500),
        retention_days=config.get("retention_days", 7),
        max_request_bytes=config.get("max_request_bytes", 1048576),
        max_total_bytes=config.get("max_total_bytes", 524288000),
    )