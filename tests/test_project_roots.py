from __future__ import annotations

from pathlib import Path

import pytest

from holocore.capture_hook import run as capture_hook_run
from holocore.engine import HoloCoreEngine
from holocore.home import HomeManager
from holocore.capture_hook import hook_response
from holocore.chat_homes import decline_project, make_project, pending_question
from holocore.project_roots import project_root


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


def _event(cwd: Path, event: str, client: str = "claude", session: str = "s1") -> dict:
    return capture_hook_run({"cwd": str(cwd), "hook_event_name": event, "session_id": session,
                             "prompt": "Remember that the parking model uses hourly bands."}, client)


def test_hook_asks_once_and_never_registers_a_folder_itself(machine, isolated_holocore_home, monkeypatch):
    monkeypatch.setattr(HoloCoreEngine, "sync_inbox", lambda self: {"synced": True})
    monkeypatch.setattr(HoloCoreEngine, "ensure_atlas", lambda self: {"refreshed": False})
    repo = machine / "code" / "Aramco"
    (repo / ".git").mkdir(parents=True)
    (repo / "notes.md").write_text("# Notes", encoding="utf-8")
    first = _event(repo, "SessionStart")
    assert str(repo) in first["ask"] and "holocore project add" in first["ask"]
    assert hook_response(first, {"hook_event_name": "SessionStart"}, "claude") == {
        "hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": first["ask"]}}
    assert "ask" not in _event(repo, "UserPromptSubmit", session="s2")  # Asked once, not every session.
    assert HomeManager(isolated_holocore_home).list_worlds()["worlds"] == []
    assert str(repo) in pending_question(isolated_holocore_home, repo)  # `holocore status` still shows it until answered.

    make_project(isolated_holocore_home, repo)
    assert pending_question(isolated_holocore_home, repo) == ""
    assert _event(repo, "Stop", session="s3")["captured"] is True
    assert sorted(path.name for path in repo.iterdir()) == [".git", "notes.md"]  # Nothing written inside the folder.


def test_declined_folders_are_not_asked_again(machine, isolated_holocore_home):
    folder = machine / "Documents" / "Budget"
    folder.mkdir(parents=True)
    assert "ask" not in _event(folder, "SessionStart")  # An empty folder isn't offered.
    (folder / "budget.xlsx").write_bytes(b"x")
    assert "ask" not in _event(folder, "stop", client="cursor", session="c1")  # Cursor's hooks can't pass it on.
    assert "ask" not in _event(folder, "Stop", session="s2")  # Nor can a Stop hook.
    assert "ask" in _event(folder, "UserPromptSubmit", session="s3")
    decline_project(isolated_holocore_home, folder)
    assert pending_question(isolated_holocore_home, folder) == ""
    assert hook_response(_event(folder, "SessionStart", session="s4"), {}, "claude") is None
    worlds = HomeManager(isolated_holocore_home).list_worlds()["worlds"]
    assert [w.get("kind") for w in worlds] == ["topic"]  # The chat went to a topic; the folder never became a project.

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
