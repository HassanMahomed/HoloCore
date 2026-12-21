"""Decide which project an AI client's working folder belongs to.

Hooks run in whatever folder the client was started in: a real project, the
user's home folder, ``C:\\Windows\\System32`` or a client's scratch folder.
Only real projects may be offered as project Worlds; see ``chat_homes`` for the rest.
"""

from __future__ import annotations

import os
from pathlib import Path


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
    """Return the git repository that owns ``cwd``, or None when it is not inside one."""
    cwd = Path(cwd).resolve()
    for candidate in (cwd, *cwd.parents):
        if (candidate / ".git").exists() and is_project_candidate(candidate, home):
            return candidate
    return None
