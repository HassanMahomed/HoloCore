from __future__ import annotations

from pathlib import Path

import pytest

from holocore.capture_hook import run as capture_hook_run
from holocore.engine import HoloCoreEngine
from holocore.home import HomeManager
from holocore.project_roots import project_root, save_project_folders


@pytest.fixture
def machine(tmp_path, monkeypatch):
    """A fake machine: tmp_path lives under TEMP, which the real rules exclude."""
    system = tmp_path / "Windows"
    (system / "System32").mkdir(parents=True)
    monkeypatch.setattr("holocore.project_roots._system_areas", lambda: [system])
    user = tmp_path / "Users" / "me"
    user.mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: user))
    monkeypatch.setattr("holocore.capture_hook.maybe_check", lambda *args, **kwargs: None)
    return tmp_path


def test_a_subfolder_of_a_project_folder_is_the_project(machine, isolated_holocore_home):
    projects = machine / "Projects"
    (projects / "Aramco" / "docs" / "drafts").mkdir(parents=True)
    save_project_folders(isolated_holocore_home, [projects])
    assert project_root(projects / "Aramco" / "docs" / "drafts", isolated_holocore_home) == projects / "Aramco"
    assert project_root(projects, isolated_holocore_home) is None


def test_git_repositories_are_projects_but_hidden_worktrees_are_not(machine):
    repo = machine / "code" / "app"
    worktree = repo / ".claude" / "worktrees" / "feature"
    worktree.mkdir(parents=True)
    (repo / ".git").mkdir()
    (worktree / ".git").write_text("gitdir: elsewhere", encoding="utf-8")
    assert project_root(worktree / ".", None) == repo
    assert project_root(machine / "code", None) is None


def test_home_system_and_holocore_home_folders_are_never_projects(machine, isolated_holocore_home):
    user = Path.home()
    (user / ".git").mkdir()
    (machine / "Windows" / "System32" / ".git").mkdir()
    assert project_root(user / "Documents", isolated_holocore_home) is None
    assert project_root(machine / "Windows" / "System32", isolated_holocore_home) is None
    assert project_root(isolated_holocore_home / "Projects" / "x", isolated_holocore_home) is None


def _hook(cwd: Path) -> dict:
    return capture_hook_run({"cwd": str(cwd), "hook_event_name": "Stop", "session_id": "s1",
                             "prompt": "Remember that the parking model uses hourly bands."}, "claude")


def test_hook_registers_an_unregistered_project(machine, isolated_holocore_home, monkeypatch):
    monkeypatch.setattr(HoloCoreEngine, "sync_inbox", lambda self: {"synced": True})
    monkeypatch.setattr(HoloCoreEngine, "ensure_atlas", lambda self: {"refreshed": False})
    projects = machine / "Projects"
    (projects / "Aramco" / "notes").mkdir(parents=True)
    save_project_folders(isolated_holocore_home, [projects])
    result = _hook(projects / "Aramco" / "notes")
    assert result["captured"] is True
    worlds = HomeManager(isolated_holocore_home).list_worlds()["worlds"]
    assert [(w["id"], Path(w["root"])) for w in worlds] == [("Aramco", projects / "Aramco")]
    assert (isolated_holocore_home / "Projects" / "Aramco" / "world.json").is_file()


def test_hook_files_other_folders_under_unsorted_without_a_code_map(machine, isolated_holocore_home, monkeypatch):
    def forbidden(self):
        raise AssertionError("no Inbox or Code Map for a folder that is not a project")
    monkeypatch.setattr(HoloCoreEngine, "sync_inbox", forbidden)
    monkeypatch.setattr(HoloCoreEngine, "ensure_atlas", forbidden)
    system = machine / "Windows" / "System32"
    result = _hook(system)
    assert result["captured"] is True
    assert result["atlas"] == {"refreshed": False, "reason": "not-a-project"}
    projects = isolated_holocore_home / "Projects"
    assert sorted(p.name for p in projects.iterdir()) == ["Unsorted"]
    assert not (system / ".holocore").exists()
    assert HomeManager(isolated_holocore_home).list_worlds()["count"] == 0


def test_hook_uses_the_innermost_registered_project(machine, isolated_holocore_home, monkeypatch):
    monkeypatch.setattr(HoloCoreEngine, "sync_inbox", lambda self: {"synced": True})
    monkeypatch.setattr(HoloCoreEngine, "ensure_atlas", lambda self: {"refreshed": False})
    outer = machine / "Proposals"
    inner = outer / "Valet"
    (inner / "src").mkdir(parents=True)
    manager = HomeManager(isolated_holocore_home)
    manager.register_world(outer, import_archive=False)
    manager.register_world(inner, import_archive=False)
    _hook(inner / "src")
    log = isolated_holocore_home / "Projects" / "Valet" / "Runtime" / "capture-diagnostics.jsonl"
    assert log.is_file()
    assert not (isolated_holocore_home / "Projects" / "Proposals" / "Runtime" / "capture-diagnostics.jsonl").exists()
