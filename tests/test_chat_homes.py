from __future__ import annotations

from pathlib import Path

import pytest

from holocore.capture_hook import run as capture_hook_run
from holocore.chat_homes import keywords
from holocore.engine import HoloCoreEngine
from holocore.home import HomeManager, world_kind


@pytest.fixture
def machine(tmp_path, monkeypatch):
    system = tmp_path / "Windows"
    (system / "System32").mkdir(parents=True)
    monkeypatch.setattr("holocore.project_roots._system_areas", lambda: [system])
    user = tmp_path / "Users" / "me"
    (user / "Documents" / "Reports").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: user))
    monkeypatch.setattr("holocore.capture_hook.maybe_check", lambda *args, **kwargs: None)

    def forbidden(self):
        raise AssertionError("only projects get an Inbox or a Code Map")
    monkeypatch.setattr(HoloCoreEngine, "sync_inbox", forbidden)
    monkeypatch.setattr(HoloCoreEngine, "ensure_atlas", forbidden)
    return tmp_path


def chat(cwd: Path, session: str, prompt: str, client: str = "claude") -> tuple[dict, dict]:
    asked = capture_hook_run({"cwd": str(cwd), "hook_event_name": "UserPromptSubmit",
                              "session_id": session, "prompt": prompt}, client)
    done = capture_hook_run({"cwd": str(cwd), "hook_event_name": "Stop", "session_id": session,
                             "last_assistant_message": "Done."}, client)
    return asked, done


def worlds(home: Path) -> dict[str, dict]:
    return {item["id"]: item for item in HomeManager(home).list_worlds()["worlds"]}


def test_general_chats_wait_for_the_turn_and_share_topics(machine, isolated_holocore_home):
    system = machine / "Windows" / "System32"
    asked, done = chat(system, "s1", "I need to send a mail to the parking client")
    assert asked == {"captured": False, "reason": "awaiting-turn-end"}
    assert done["captured"] is True and done["messages"] == 2
    chat(system, "s2", "Draft a mail to the client about their invoices")
    chat(system, "s3", "Research airport parking technology")
    found = worlds(isolated_holocore_home)
    assert sorted(found) == ["Research Airport Parking", "Send Mail Parking"]
    topic = found["Send Mail Parking"]
    assert world_kind(topic) == "topic"
    assert Path(topic["storage"]).parent == isolated_holocore_home / "Topics"
    assert not (Path(topic["storage"]) / "CodeMap").exists()
    assert not (isolated_holocore_home / "Projects").exists() or not any((isolated_holocore_home / "Projects").iterdir())
    assert not (system / ".holocore").exists()


def test_document_work_becomes_a_workspace_named_after_its_folder(machine, isolated_holocore_home):
    reports = Path.home() / "Documents" / "Reports"
    capture_hook_run({"cwd": str(reports), "hook_event_name": "UserPromptSubmit", "session_id": "w1",
                      "prompt": "Add a totals row to the Q3 sheet"}, "claude")
    placed = capture_hook_run({"cwd": str(reports), "hook_event_name": "PostToolUse", "session_id": "w1",
                               "tool_name": "Edit", "tool_input": {"file_path": "Q3.xlsx"}}, "claude")
    assert placed["captured"] is True and placed["messages"] == 1  # The held request, saved once.
    done = capture_hook_run({"cwd": str(reports), "hook_event_name": "Stop", "session_id": "w1"}, "claude")
    assert done["captured"] is False and done["reason"] == "missing-transcript-path"
    workspace = worlds(isolated_holocore_home)["Reports"]
    assert world_kind(workspace) == "workspace"
    assert Path(workspace["root"]) == reports
    assert Path(workspace["storage"]) == isolated_holocore_home / "Workspaces" / "Reports"
    assert not (Path(workspace["storage"]) / "CodeMap").exists()
    assert not (reports / ".holocore").exists()  # Nothing is written into the user's documents.
    assert len(worlds(isolated_holocore_home)) == 1


def test_a_request_that_names_a_project_goes_to_that_project(machine, isolated_holocore_home):
    project = machine / "code" / "finance-dashboard"
    project.mkdir(parents=True)
    HomeManager(isolated_holocore_home).register_world(project, import_archive=False)
    _, done = chat(machine / "Windows" / "System32", "n1", "Why does sign-in fail in the finance dashboard?")
    assert done["captured"] is True
    assert sorted(worlds(isolated_holocore_home)) == ["finance-dashboard"]
    log = isolated_holocore_home / "Projects" / "finance-dashboard" / "Runtime" / "capture-diagnostics.jsonl"
    assert log.is_file()


def test_codex_background_helpers_are_not_captured(machine, isolated_holocore_home):
    helper = Path.home() / ".codex" / "memories"
    helper.mkdir(parents=True)
    result = capture_hook_run({"cwd": str(helper), "hook_event_name": "Stop", "session_id": "h1",
                               "prompt": "Consolidate memory files"}, "codex")
    assert result == {"captured": False, "reason": "client-helper"}
    assert worlds(isolated_holocore_home) == {}


def test_topic_keywords_drop_filler_and_fold_plurals():
    assert keywords("Can you please help me check the invoices for Aramco?") == ["invoice", "aramco"]


def test_sync_never_sets_up_workspaces_or_topics(machine, isolated_holocore_home, monkeypatch):
    from holocore import lifecycle
    manager = HomeManager(isolated_holocore_home)
    reports = Path.home() / "Documents" / "Reports"
    manager.register_world(reports, import_archive=False, kind="workspace")
    topic = manager.storage_container("topic") / "Send Mail"
    topic.mkdir(parents=True)
    manager.register_world(topic, import_archive=False, kind="topic")
    touched = []
    monkeypatch.setattr(lifecycle, "bootstrap_project", lambda root, **kwargs: touched.append(root))
    monkeypatch.setattr("holocore.obsidian_vault.build_obsidian_vault", lambda home: {})
    monkeypatch.setattr("holocore.install.inspect_client_connections", lambda: {})
    report = lifecycle.sync_all(isolated_holocore_home)
    assert touched == []
    assert sorted(item["kind"] for item in report["worlds"]) == ["topic", "workspace"]
    assert list(reports.iterdir()) == []
