"""Plugin entry tests: register() hook wiring and the disable switch."""

import importlib.util
import sys
from pathlib import Path

import yaml

from context_monitor.store import Store

ROOT = Path(__file__).resolve().parent.parent
ENTRY_PATH = ROOT / "__init__.py"


def load_entry():
    """Load the plugin entry as a package so register()'s relative imports resolve."""
    name = "ctxmon_entry_pkg"
    spec = importlib.util.spec_from_file_location(
        name, ENTRY_PATH, submodule_search_locations=[str(ROOT)])
    if spec is None or spec.loader is None:
        raise ImportError("cannot load " + str(ENTRY_PATH))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class FakeCtx:
    def __init__(self, settings=None):
        self.settings = settings or {}
        self.hooks = []

    def get_config(self, key, default):
        return self.settings.get(key, default)

    def register_hook(self, name, handler):
        self.hooks.append((name, handler))


def test_register_wires_all_hooks(tmp_path, monkeypatch):
    module = load_entry()
    store = Store(db_path=tmp_path / "entry.db")
    monkeypatch.setattr(module, "_open_store", lambda config: store)
    ctx = FakeCtx()
    module.register(ctx)
    assert [name for name, _ in ctx.hooks] == [name for name, _ in module.HOOKS]
    assert len(ctx.hooks) == 8


def test_register_disabled_opens_nothing(tmp_path, monkeypatch):
    module = load_entry()
    opened = []
    monkeypatch.setattr(module, "_open_store",
                        lambda config: opened.append(config))
    ctx = FakeCtx({"capture_enabled": False})
    module.register(ctx)
    assert ctx.hooks == []
    assert opened == []


def test_hooks_match_manifest():
    module = load_entry()
    hooks = {name for name, _ in module.HOOKS}
    manifest = yaml.safe_load((ROOT / "plugin.yaml").read_text())
    assert hooks == set(manifest["provides_hooks"])