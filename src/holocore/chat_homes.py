"""Give every captured AI session a named home: a project, a workspace or a topic.

Order, first match wins:
  1. The working folder is inside a registered World: the innermost one.
  2. Codex's own background helpers (its folders, no transcript): not captured.
  3. The session touched a file outside any project: a document Workspace named after its folder.
  4. The request names a registered project: that project.
  5. Otherwise: a Topic named from the request and shared by similar requests.

A folder is never made a project silently. The first time an AI tool works in
a folder that looks like a project (a git repository, or a folder with files),
the route carries a question for the agent to ask the user once; the user's
answer goes through ``make_project`` or ``decline_project``.

A session outside a project waits for its first file or the end of the turn
before it is placed, so document work is not mistaken for a general chat.
The decision is remembered per session.
"""

from __future__ import annotations

import json
import math
import os
import re
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Mapping

from .activity import _PAUSE_EVENTS, _TERMINAL_EVENTS, _walk_paths, normalize_hook_payload
from .home import HomeError, HomeManager, world_kind
from .project_roots import is_project_candidate, project_root

SESSIONS_FILE = "session-homes.json"
TOPICS_FILE = "topics.json"
OFFERS_FILE = "project-offers.json"
KEEP_SESSIONS = timedelta(days=30)
_DECIDING_EVENTS = {name.replace("_", "") for name in _TERMINAL_EVENTS | _PAUSE_EVENTS}
# Hook events whose output each client adds to the agent's context (from each client's hook documentation).
# Cursor and OpenCode are not listed: their agents learn of the question from `holocore status`.
_CONTEXT_EVENTS = frozenset({"sessionstart", "userpromptsubmit", "pretooluse", "posttooluse"})
CAN_ASK = {"claude": _CONTEXT_EVENTS, "codex": _CONTEXT_EVENTS, "gemini": frozenset({"aftertool"})}
_WORD = re.compile(r"[a-z][a-z'-]{2,}")
_STOP = frozenset("""
a about above after again all also am an and any are as at be been being but by can could did do does doing
done don't down each else even ever every for from get gets give go going got had has have having he her here
him his how i i'd i'll i'm i've if in into is it it's its just let let's like make me more most my need needs
no not now of off on once one only or other our out over please put really same see she should show so some
such take tell than thank thanks that that's the their them then there these they thing things this those
through to too try under until up us use using very want wants was way we well were what when where which
while who why will with without would yes yet you you're your yours help hello hi okay ok sure check fix
update create write add change new file files folder folders find look able read run work working today
""".split())


@dataclass(frozen=True)
class Route:
    action: str  # "capture", "wait" or "skip"
    root: Path | None = None
    kind: str = "project"
    reason: str = ""
    ask: str = ""  # A question for the agent to put to the user, once.


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _key(path: Path) -> str:
    return os.path.normcase(str(path))


def _event(payload: Mapping[str, Any]) -> str:
    return str(payload.get("hook_event_name") or payload.get("event") or "").casefold().replace("_", "").replace("-", "")


def _inside(path: Path, parent: Path) -> bool:
    return _key(path) == _key(parent) or _key(path).startswith(_key(parent).rstrip("\\/") + os.sep)


def _read(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def _write(path: Path, value: Mapping[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(temporary, path)


# ----- request text and topics ------------------------------------------------

def request_text(payload: Mapping[str, Any]) -> str:
    """The user's words, without injected instruction blocks."""
    for key in ("prompt", "user_message"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            lines = [line for line in value.splitlines() if line.strip() and not line.lstrip().startswith(("#", "<"))]
            return " ".join(lines)[:600]
    return ""


def keywords(text: str) -> list[str]:
    """Content words in order of first appearance, with a plain plural folded."""
    found: list[str] = []
    for word in _WORD.findall(text.casefold()):
        word = word.strip("'-")
        if word.endswith("s") and not word.endswith("ss") and len(word) > 4:
            word = word[:-1]
        if len(word) >= 3 and word not in _STOP and word not in found:
            found.append(word)
    return found


def topic_name(words: list[str]) -> str:
    name = " ".join(word.capitalize() for word in words[:3])
    return name[:40].strip() or "General Chat"


class Topics:
    """Topic names with the keywords of the requests filed under them."""

    def __init__(self, home: Path):
        self.home = Path(home)
        self.path = self.home / "Runtime" / TOPICS_FILE

    def choose(self, text: str) -> str:
        words = keywords(text)
        data = _read(self.path)
        topics = data.setdefault("topics", {})
        best, score = None, 0
        for name, entry in topics.items():
            known = set(entry.get("keywords", {}))
            overlap = known.intersection(words)
            title = set(keywords(name))
            # Join on two shared words, or on at least half of the topic's own name.
            if len(overlap) >= 2 or (title and len(overlap & title) >= math.ceil(len(title) / 2)):
                value = len(overlap) + 2 * len(overlap & title)
                if value > score:
                    best, score = name, value
        if best is None:
            best = topic_name(words)
            taken = {str(item.get("id", "")).casefold() for item in HomeManager(self.home).list_worlds()["worlds"]
                     if world_kind(item) != "topic"}
            if best.casefold() in taken:
                best = f"{best} (topic)"
        counts = topics.setdefault(best, {"keywords": {}})["keywords"]
        for word in words[:12]:
            counts[word] = counts.get(word, 0) + 1
        topics[best]["keywords"] = dict(sorted(counts.items(), key=lambda item: -item[1])[:40])
        _write(self.path, data)
        return best


# ----- asking before a folder becomes a project ------------------------------------

class ProjectOffers:
    """Folders the user has been asked about: "asked" until they answer, then "declined" or gone."""

    def __init__(self, home: Path):
        self.path = Path(home) / "Runtime" / OFFERS_FILE

    def state(self, folder: Path) -> str | None:
        return (_read(self.path).get("folders", {}).get(_key(folder)) or {}).get("state")

    def _set(self, folder: Path, state: str | None) -> None:
        data = _read(self.path)
        folders = data.setdefault("folders", {})
        if state is None:
            folders.pop(_key(folder), None)
        else:
            folders[_key(folder)] = {"folder": str(folder), "state": state, "at": _now().isoformat()}
        _write(self.path, data)

    def mark_asked(self, folder: Path) -> None:
        self._set(folder, "asked")

    def decline(self, folder: Path) -> None:
        self._set(folder, "declined")

    def clear(self, folder: Path) -> None:
        self._set(folder, None)


def offer_candidate(cwd: Path, home: Path) -> Path | None:
    """The folder to offer as a project: its git repository, or the folder itself when it holds files."""
    candidate = project_root(cwd, home)
    if candidate is not None:
        return candidate
    try:
        has_files = is_project_candidate(cwd, home) and any(cwd.iterdir())
    except OSError:
        return None
    return cwd if has_files else None


def ask_text(folder: Path) -> str:
    return (
        f"HoloCore: the folder {folder} is not a HoloCore project yet. In your next reply, ask the user once: "
        f"\"Make {folder.name} a HoloCore project? HoloCore keeps its maps, chats and memories in the HoloCore Home "
        "and writes nothing inside the folder.\" "
        f"If they say yes, run `holocore project add \"{folder}\"` (or call the holocore_project_add tool). "
        f"If they say no, run `holocore project decline \"{folder}\"` (or call holocore_project_decline). "
        "Don't ask again after either answer."
    )


def pending_question(home: Path, cwd: Path) -> str:
    """The question to ask when ``cwd`` looks like a project the user hasn't answered about yet."""
    cwd = Path(cwd).resolve()
    if Router(home).owner(cwd, ("project",)) is not None:
        return ""
    candidate = offer_candidate(cwd, Path(home))
    if candidate is None or ProjectOffers(home).state(candidate) == "declined":
        return ""
    return ask_text(candidate)


def make_project(home: Path, folder: Path) -> dict:
    """Register a folder as a project at the user's request. Nothing is written inside the folder."""
    folder = Path(folder).expanduser().resolve()
    if not is_project_candidate(folder, home):
        raise HomeError(f"{folder} is a system, temporary or hidden folder, so it can't be a project")
    report = HomeManager(home).register_world(folder, import_archive=False)
    ProjectOffers(home).clear(folder)
    from .config import Config
    from .engine import HoloCoreEngine

    try:  # The Home's own record of the project, so nothing is written inside the folder.
        config = Config.load(Path(report["world"]["storage"]) / "world.json", root=folder)
        report["code_map"] = HoloCoreEngine(folder, config).ensure_atlas()
        from .file_index import write_file_index
        report["files"] = str(write_file_index(folder, config))
    except Exception as exc:  # The project stays registered; its Code Map is built on the next capture.
        report["code_map"] = {"error": str(exc)}
    return report


def decline_project(home: Path, folder: Path) -> dict:
    folder = Path(folder).expanduser().resolve()
    ProjectOffers(home).decline(folder)
    return {"declined": True, "folder": str(folder)}


# ----- sessions ---------------------------------------------------------------

class SessionHomes:
    """Remember where each session was placed, and a session's request while it waits."""

    def __init__(self, home: Path):
        self.path = Path(home) / "Runtime" / SESSIONS_FILE

    def get(self, key: str) -> dict | None:
        return _read(self.path).get("sessions", {}).get(key)

    def put(self, key: str, value: Mapping[str, Any]) -> None:
        data = _read(self.path)
        sessions = data.setdefault("sessions", {})
        cutoff = (_now() - KEEP_SESSIONS).isoformat()
        for stale in [name for name, item in sessions.items() if str(item.get("at", "")) < cutoff]:
            sessions.pop(stale)
        sessions[key] = {**value, "at": _now().isoformat()}
        _write(self.path, data)

    def take_held(self, key: str) -> str:
        """Hand over, once, the request a session held while it waited for a place."""
        data = _read(self.path)
        entry = data.get("sessions", {}).get(key) or {}
        held = str(entry.pop("held", "") or "")
        if held:
            _write(self.path, data)
        return held


def session_key(payload: Mapping[str, Any], client: str) -> str | None:
    session = normalize_hook_payload(payload, client).get("session_id")
    return f"{client}:{session}" if session else None


def is_client_helper(payload: Mapping[str, Any], client: str, cwd: Path) -> bool:
    """Codex runs its own helpers (titles, safety checks, memory upkeep) in its folders, without a transcript."""
    if client != "codex" or payload.get("transcript_path"):
        return False
    folders = [Path.home() / ".codex"]
    if os.environ.get("LOCALAPPDATA"):
        folders.append(Path(os.environ["LOCALAPPDATA"]) / "OpenAI" / "Codex")
    return any(_inside(cwd, folder.resolve()) for folder in folders)


def touched_files(payload: Mapping[str, Any], client: str, cwd: Path) -> list[Path]:
    files = []
    for raw in _walk_paths(normalize_hook_payload(payload, client)):
        path = Path(raw).expanduser()
        if not path.suffix:
            continue  # Working directories and folders say nothing about the document.
        files.append((path if path.is_absolute() else cwd / path).resolve(strict=False))
    return files


class Router:
    def __init__(self, home: Path):
        self.home = Path(home)
        self.manager = HomeManager(self.home)

    def _worlds(self) -> list[dict]:
        return [item for item in self.manager.list_worlds()["worlds"] if item.get("root")]

    def owner(self, path: Path, kinds: tuple[str, ...] = ("project", "workspace")) -> Path | None:
        """The innermost registered World of these kinds that contains ``path``."""
        owners = [Path(item["root"]).resolve() for item in self._worlds() if world_kind(item) in kinds]
        owners = [root for root in owners if _inside(path, root)]
        return max(owners, key=lambda root: len(root.parts)) if owners else None

    def project_for(self, path: Path) -> Path | None:
        return self.owner(path, ("project",))

    def workspace_for(self, files: list[Path]) -> Route | None:
        for file in files:
            project = self.project_for(file.parent)
            if project is not None:
                return Route("capture", project, "project", "file-in-project")
            if project_root(file.parent, self.home) is not None:
                continue  # Code in a repository that isn't a project yet: the user is asked, not given a workspace.
            existing = self.owner(file.parent, ("workspace",))
            if existing is not None:
                return Route("capture", existing, "workspace", "document-folder")
            if is_project_candidate(file.parent, self.home):
                try:
                    self.manager.register_world(file.parent, import_archive=False, kind="workspace")
                except HomeError:
                    continue  # Same name as another World: try the next file.
                return Route("capture", file.parent, "workspace", "document-folder")
        return None

    def named_project(self, text: str) -> Path | None:
        spoken = " " + re.sub(r"[-_\s]+", " ", text.casefold()) + " "
        matches = []
        for item in self._worlds():
            if world_kind(item) != "project":
                continue
            for name in {str(item.get("id", "")), str(item.get("name", ""))}:
                name = re.sub(r"[-_\s]+", " ", name.casefold()).strip()
                if len(name) >= 4 and re.search(r"(?<![a-z0-9])" + re.escape(name) + r"(?![a-z0-9])", spoken):
                    matches.append((len(name), Path(item["root"])))
        return max(matches)[1] if matches else None

    def topic(self, text: str) -> Path:
        name = Topics(self.home).choose(text)
        root = self.manager.storage_container("topic") / name
        root.mkdir(parents=True, exist_ok=True)
        self.manager.register_world(root, import_archive=False, kind="topic")
        return root

    def offer(self, payload: Mapping[str, Any], client: str, cwd: Path) -> str:
        """The question to ask about this folder, the first time a client can show it to the agent."""
        if _event(payload) not in CAN_ASK.get(client, ()):
            return ""
        candidate = offer_candidate(cwd, self.home)
        if candidate is None or self.owner(candidate, ("project", "workspace")) is not None:
            return ""
        offers = ProjectOffers(self.home)
        if offers.state(candidate) is not None:
            return ""
        offers.mark_asked(candidate)
        return ask_text(candidate)

    def route(self, payload: Mapping[str, Any], client: str, cwd: Path) -> Route:
        project = self.project_for(cwd)
        if project is not None:
            return Route("capture", project, "project", "working-folder")
        if self.owner(cwd, ("workspace",)) is not None:
            return Route("capture", self.owner(cwd, ("workspace",)), "workspace", "working-folder")
        if is_client_helper(payload, client, cwd):
            return Route("skip", reason="client-helper")
        ask = self.offer(payload, client, cwd)  # Before placing, so a document folder is still offered as a project.
        return replace(self._place(payload, client, cwd), ask=ask)

    def _place(self, payload: Mapping[str, Any], client: str, cwd: Path) -> Route:
        sessions, key = SessionHomes(self.home), session_key(payload, client)
        known = sessions.get(key) if key else None
        if known and known.get("root"):
            return Route("capture", Path(known["root"]), known.get("kind", "project"), "session")
        text = request_text(payload) or str((known or {}).get("request", ""))

        route = self.workspace_for(touched_files(payload, client, cwd))
        if route is None:
            if key and _event(payload) not in _DECIDING_EVENTS:
                sessions.put(key, {"request": text, "held": text, "cwd": str(cwd)})
                return Route("wait", reason="awaiting-turn-end")
            named = self.named_project(text) if text else None
            route = (Route("capture", named, "project", "named-in-request") if named is not None
                     else Route("capture", self.topic(text), "topic", "topic"))
        if key:
            sessions.put(key, {"root": str(route.root), "kind": route.kind, "request": text,
                               "held": str((known or {}).get("held", ""))})
        return route
