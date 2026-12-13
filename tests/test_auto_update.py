from __future__ import annotations

import json

from holocore import auto_update


class _Response:
    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self, _limit):
        return json.dumps({"tag_name": "v9.0.0"}).encode()


def test_auto_update_is_disabled_by_default_and_never_contacts_network(tmp_path, monkeypatch):
    def unexpected(*_args, **_kwargs):
        raise AssertionError("network should not be used while automatic updates are disabled")

    monkeypatch.setattr(auto_update.urllib.request, "urlopen", unexpected)
    result = auto_update.maybe_check(tmp_path, current_version="0.7.2")
    assert result["reason"] == "disabled"
    assert result["checked"] is False


def test_enabled_update_checks_once_and_queues_only_at_session_end(tmp_path, monkeypatch):
    auto_update.configure(tmp_path, enabled=True)
    calls = []
    monkeypatch.setattr(auto_update.urllib.request, "urlopen", lambda *_args, **_kwargs: _Response())
    monkeypatch.setattr(auto_update, "_launch_update", lambda home, latest: calls.append(str(home)) or True)

    checked = auto_update.maybe_check(
        tmp_path, current_version="0.7.2", session_ending=True, force=True
    )
    assert checked["checked"] is True
    assert checked["latest_version"] == "9.0.0"
    assert checked["update_available"] is True
    assert checked["update_queued"] is True
    assert calls == [str(tmp_path)]

    not_due = auto_update.maybe_check(tmp_path, current_version="0.7.2")
    assert not_due["checked"] is False
    assert not_due["reason"] == "not-due"


def test_queued_update_is_retried_for_a_new_release_and_after_a_day(tmp_path, monkeypatch):
    auto_update.configure(tmp_path, enabled=True)
    calls = []
    monkeypatch.setattr(auto_update.urllib.request, "urlopen", lambda *_args, **_kwargs: _Response())
    monkeypatch.setattr(auto_update, "_launch_update", lambda home, latest: calls.append(latest) or True)
    check = lambda: auto_update.maybe_check(tmp_path, current_version="1.0.0", session_ending=True, force=True)

    check(); check()
    assert calls == ["9.0.0"]  # queued once for the same release

    state = json.loads((tmp_path / "Runtime" / "auto-update.json").read_text())
    state["update_queued_at"] = "2000-01-01T00:00:00+00:00"
    (tmp_path / "Runtime" / "auto-update.json").write_text(json.dumps(state))
    check()
    assert calls == ["9.0.0", "9.0.0"]  # retried after a day, e.g. because MCP servers held files open

    state = json.loads((tmp_path / "Runtime" / "auto-update.json").read_text())
    state["update_queued_for"] = "8.0.0"
    (tmp_path / "Runtime" / "auto-update.json").write_text(json.dumps(state))
    check()
    assert calls == ["9.0.0", "9.0.0", "9.0.0"]  # an older queued release does not block a newer one


def test_pinned_git_install_is_reinstalled_at_the_new_tag(tmp_path):
    (tmp_path / "uv-receipt.toml").write_text(
        '[tool]\nrequirements = [{ name = "holocore", git = "https://github.com/HassanMahomed/HoloCore.git?rev=v1.1.0" }]\n'
    )
    assert auto_update._uv_upgrade_args(tmp_path, "1.2.0") == [
        "tool", "install", "--force", "holocore @ git+https://github.com/HassanMahomed/HoloCore.git@v1.2.0"]


def test_unpinned_install_uses_uv_upgrade(tmp_path):
    (tmp_path / "uv-receipt.toml").write_text('[tool]\nrequirements = [{ name = "holocore" }]\n')
    assert auto_update._uv_upgrade_args(tmp_path, "1.2.0") == ["tool", "upgrade", "holocore"]
    assert auto_update._uv_upgrade_args(tmp_path / "missing", "1.2.0") == ["tool", "upgrade", "holocore"]


def test_updater_waits_for_processes_running_from_the_install(tmp_path):
    script = auto_update._update_script(tmp_path, "& 'uv' 'tool' 'upgrade' 'holocore'")
    assert "Get-CimInstance Win32_Process" in script and "exit 1" in script
    assert script.index("Get-CimInstance") < script.index("& 'uv'")
