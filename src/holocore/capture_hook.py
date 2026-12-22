"""Non-blocking AI-client hook entrypoint for activity and chat capture."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Mapping

from .capture import capture_hook
from .engine import HoloCoreEngine
from .config import Config
from .chat_homes import Route, Router, SessionHomes, request_text, session_key
from .activity import ActivityLedger
from .file_index import write_file_index
from .auto_update import maybe_check
from . import __version__


def _route(payload: Mapping[str, Any], client: str, cwd: Path) -> Route:
    """Find the named home for this session: a project, a workspace or a topic."""
    home = Config._selected_home()
    if not home:
        return Route("capture", cwd, "project", "no-home")
    router = Router(home)
    try:
        return router.route(payload, client, cwd)
    except Exception as exc:
        # An unreadable registry or a name clash must not lose the chat: give it a topic.
        try:
            return Route("capture", router.topic(request_text(payload)), "topic", f"fallback:{type(exc).__name__}")
        except Exception as final:
            return Route("skip", reason=f"routing-error:{type(final).__name__}")


def _diagnostic(root: Path, payload: Mapping[str, Any], result: Mapping[str, Any]) -> None:
    path = Config.load(root=root).state_dir / "capture-diagnostics.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    entry = {"timestamp": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(), "event": payload.get("hook_event_name", "unknown"), "session_id": payload.get("session_id"), "turn_id": payload.get("turn_id"), "cwd": str(root), "transcript_path": payload.get("transcript_path"), "captured": result.get("captured", False), "reason": result.get("reason"), "messages": result.get("messages", 0), "committed": result.get("committed", False), "archive_entry": result.get("archive_entry")}
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry, ensure_ascii=False, default=str) + "\n")


def _fallback_messages(payload: Mapping[str, Any]) -> list[dict[str, str]]:
    messages: list[dict[str, str]] = []
    for key in ("prompt", "user_message"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            messages.append({"role": "user", "content": value.strip()})
            break
    value = payload.get("last_assistant_message")
    if isinstance(value, str) and value.strip():
        messages.append({"role": "assistant", "content": value.strip()})
    return messages


def run(payload: Mapping[str, Any], client: str) -> dict[str, Any]:
    cwd = Path(str(payload.get("cwd") or Path.cwd())).expanduser().resolve(strict=False)
    route = _route(payload, client, cwd)
    result = _capture(payload, client, route)
    if route.ask:
        result["ask"] = route.ask
    return result


def _capture(payload: Mapping[str, Any], client: str, route: Route) -> dict[str, Any]:
    if route.action != "capture" or route.root is None:
        # Client helpers are not the user's work; a waiting session is placed at the end of its turn.
        return {"captured": False, "reason": route.reason}
    root, is_project = route.root, route.kind == "project"
    key = session_key(payload, client)
    if route.reason != "no-home" and key and not request_text(payload):
        # A request held while the session waited for a place is restored once,
        # for clients whose words reach HoloCore only through the hook payload.
        held = SessionHomes(Config._selected_home()).take_held(key)
        if held:
            payload = {**payload, "prompt": held}
    config = Config.load(root=root)
    project_id = config.world_id or root.name
    try:
        activity = ActivityLedger(config.memory_path).record_hook(
            payload, client=client, project_id=project_id
        )
    except Exception as exc:  # Activity capture must never block the client.
        activity = {"recorded": False, "reason": f"activity-error:{type(exc).__name__}"}
    if activity.get("recorded"):
        try:
            event = str(payload.get("hook_event_name") or payload.get("event") or "")
            maybe_check(
                config.home or config.state_dir.parent,
                current_version=__version__,
                session_ending=event.casefold().replace("_", "").replace("-", "") == "sessionend",
            )
        except Exception:
            # Updates are opportunistic. A missing network connection or an
            # updater problem must never delay or break the parent AI client.
            pass
    if client in {"cursor", "gemini", "opencode"}:
        # These clients currently contribute action history only. Their hooks
        # must not copy prompts, replies, or raw transcripts into Chat History.
        result = {"captured": False, "reason": "activity-only-client", "activity": activity}
        _diagnostic(root, payload, result)
        return result
    # Older projects kept their transcript cursor inside the project; new ones keep it in the Home.
    legacy = root / ".holocore" / "capture-state.json"
    state = legacy if is_project and legacy.is_file() else config.state_dir / "capture-state.json"
    report = capture_hook(payload, client, state)
    messages = list(report.get("messages", [])) or _fallback_messages(payload)
    if not messages:
        result = {"captured": False, "reason": report.get("reason", "no-messages")}
        if activity.get("recorded"):
            result["activity"] = activity
        _diagnostic(root, payload, result); return result
    engine = HoloCoreEngine(root, config)
    result = engine.ingest_chat(messages, source=f"{client}:{report.get('source') or 'hook'}")
    # Advance the transcript cursor immediately after successful ingestion so
    # an unrelated Atlas refresh failure cannot cause duplicate LLM calls.
    committed = report.commit()
    # A safe point: this chat's memories are committed. Never waits, and a blocked checkpoint is reported.
    checkpoint = engine.router.memories.checkpoint_wal()
    if not is_project:
        # Workspaces are document folders and Topics hold only chats: no Inbox and no Code Map.
        inbox = {"synced": False, "reason": "not-a-project"}
        atlas = {"refreshed": False, "reason": "not-a-project"}
    else:
        try:
            inbox = engine.sync_inbox()
            atlas = inbox.get("atlas") or engine.ensure_atlas()
            write_file_index(root, config)  # This session's file activity, listed in the Home.
        except Exception as exc:  # Capture must never break the parent AI client.
            inbox = {"synced": False, "warning": type(exc).__name__}
            atlas = {"refreshed": False, "warning": type(exc).__name__}
    result = {
        "captured": True,
        "messages": len(messages),
        "committed": committed,
        "checkpoint": checkpoint,
        "archive_entry": result.get("archive_entry"),
        "inbox": inbox,
        "atlas": atlas,
        "activity": activity,
    }; _diagnostic(root, payload, result); return result


def main() -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument(
        "--client", choices=("claude", "codex", "cursor", "gemini", "opencode"), required=True
    )
    args = parser.parse_args()
    payload: dict = {}
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        payload = payload if isinstance(payload, dict) else {}
        result = run(payload, args.client)
    except Exception as exc:
        result = {"captured": False, "reason": f"hook-error:{type(exc).__name__}"}
    response = hook_response(result, payload, args.client)
    if response is not None:
        sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
    return 0


def hook_response(result: Mapping[str, Any], payload: Mapping[str, Any], client: str) -> dict | None:
    """What the hook prints: nothing, except a question for the agent or the JSON Cursor and Gemini require."""
    if result.get("ask") and client in {"claude", "codex", "gemini"}:
        event = str(payload.get("hook_event_name") or "")
        return {"hookSpecificOutput": {"hookEventName": event, "additionalContext": result["ask"]}}
    return {} if client in {"cursor", "gemini"} else None


if __name__ == "__main__":
    raise SystemExit(main())
