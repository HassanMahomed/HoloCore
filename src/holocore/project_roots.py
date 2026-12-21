"""Decide which project an AI client's working folder belongs to.

Hooks run in whatever folder the client was started in: a real project, the
user's home folder, ``C:\\Windows\\System32`` or a client's scratch folder.
Only real projects may become Worlds. Everything else is "Unsorted".
"""

from __future__ import annotations

import json
import os
from pathlib import Path

SETTINGS_FILE = "project-folders.json"
UNSORTED = "Unsorted"


def settings_path(home: Path) -> Path:
    return Path(home) / "Runtime" / SETTINGS_FILE


def project_folders(home: Path) -> list[Path]:
    """Folders whose direct subfolders are each a project, such as ``C:\\Projects``."""
    try:
        raw = json.loads(settings_path(home).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    folders = raw.get("folders") if isinstance(raw, dict) else None
    return [Path(str(item)).expanduser().resolve() for item in folders or [] if str(item).strip()]


def save_project_folders(home: Path, folders: list[Path]) -> list[Path]:
    unique: list[Path] = []
    for folder in folders:
        folder = Path(folder).expanduser().resolve()
        if all(_key(folder) != _key(item) for item in unique):
            unique.append(folder)
    path = settings_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps({"folders": [str(item) for item in unique]}, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, path)
    return unique


def _key(path: Path) -> str:
    return os.path.normcase(str(path))


def _within(path: Path, parent: Path) -> bool:
    return _key(path) == _key(parent) or _key(path).startswith(_key(parent).rstrip("\\/") + os.sep)


def _system_areas() -> list[Path]:
    names = ("SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramData",
             "APPDATA", "LOCALAPPDATA", "TEMP", "TMP")
    return [Path(os.environ[name]).resolve() for name in names if os.environ.get(name)]


def _excluded_areas(home: Path | None) -> list[Path]:
    areas = _system_areas()
    if home:
        areas.append(Path(home).resolve())
    return areas


def is_project_candidate(path: Path, home: Path | None = None) -> bool:
    """A folder that can stand for a project: not a system, temporary or hidden location."""
    path = Path(path).resolve()
    if path.parent == path:  # A drive or filesystem root.
        return False
    user = Path.home().resolve()
    if _within(user, path):  # The user's home folder or one of its parents.
        return False
    if any(_within(path, area) for area in _excluded_areas(home)):
        return False
    # Hidden folders hold client state and worktrees, for example ~/.codex or .claude/worktrees.
    return not any(part.startswith(".") for part in path.parts[1:])


def project_root(cwd: Path, home: Path | None = None) -> Path | None:
    """Return the project folder that owns ``cwd``, or None when it is not inside a project."""
    cwd = Path(cwd).resolve()
    if home:
        for folder in project_folders(home):
            if _within(cwd, folder) and _key(cwd) != _key(folder):
                candidate = Path(*cwd.parts[:len(folder.parts) + 1])
                if is_project_candidate(candidate, home):
                    return candidate
    for candidate in (cwd, *cwd.parents):
        if (candidate / ".git").exists() and is_project_candidate(candidate, home):
            return candidate
    return None
