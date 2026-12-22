"""Read-only flow board of HoloCore activity: projects, AI sessions, memories, and changed files.

The Obsidian plugin runs ``holocore board --json`` and draws this structure. Every link
here comes from a recorded relationship in the Memories database; nothing is inferred.
"""
from __future__ import annotations

import json
import os
import re
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from pathlib import Path, PureWindowsPath
from threading import Event

from .desktop_service import _read_only, _rows, activity_label, is_noise
from .folder_layout import HomeLayout
from .home import HomeManager, world_kind

FORMAT = "holocore-board"
FORMAT_VERSION = 1
MEMORIES_PER_SESSION = 4
MEMORIES_PER_PROJECT = 3
MAPPED_FILES_LIMIT = 500  # Untouched Code Map files shown for one opened project.
OVERVIEW_FILES_PER_PROJECT = 120  # A spread sample per project, so the overview reads as clusters.
_CODE_MAP_FILES: dict[str, tuple[float, list[str]]] = {}  # graph.json path -> (mtime, file sources)
_TAG = re.compile(r"<[a-z][a-z0-9_-]*>", re.IGNORECASE)


def _stamp(path: Path):
    try:
        info = path.stat()
        return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size
    except FileNotFoundError:
        return None


def stream_board(home=None, *, stop: Event, interval: float = 1, **filters):
    """Yield an initial snapshot and coalesced changes. Never hold a read transaction while idle."""
    manager = HomeManager(home)
    database = HomeLayout(manager.home).memories / "animus.db"
    previous = revision = identity = connection = None
    with ExitStack() as stack:
        while not stop.is_set():
            info = _stamp(database)
            current = info and info[:2]
            if current != identity:
                stack.close()
                connection = _read_only(database) if current else None
                if connection is not None:
                    stack.callback(connection.close)
                identity = current if connection is not None else None
            # data_version detects commits even while SQLite writes to the WAL.
            version = connection.execute("PRAGMA data_version").fetchone()[0] if connection is not None else None
            minute = int(datetime.now(timezone.utc).timestamp() // 60) if filters.get("days", 7) else None
            token = (identity, version, _stamp(manager.worlds_path), minute)
            if token != revision:
                revision = token
                snapshot = build_board(manager.home, **filters)
                content = {k: v for k, v in snapshot.items() if k != "generated_at"}
                if content != previous:
                    previous = content
                    yield snapshot
            stop.wait(interval)


def _metadata(value) -> dict:
    try:
        parsed = json.loads(value or "{}")
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _same_path(a: str, b: str) -> bool:
    return str(PureWindowsPath(a)).casefold().rstrip("\\") == str(PureWindowsPath(b)).casefold().rstrip("\\")


def _title(text: str) -> str:
    """First recorded line of the session, without injected <tag> blocks."""
    return _TAG.split(text, 1)[0].strip()[:160]


def _memory(row, project: str, session: str | None) -> dict:
    content = str(row["content"] or "")
    text = " ".join((_TAG.split(content, 1)[0].strip() or content).split())
    return {"id": f"memory:{row['id']}", "project": project, "session": session,
            "kind": row["kind"] or "memory", "created_at": row["created_at"], "text": text[:280]}


def _file_activity(database: Path, sessions: list[dict]) -> dict[str, list]:
    """Rank files once per main session, including its direct subagents.

    An attempted operation is not evidence that a file changed. Only recognised
    completion hooks count as reads or edits. Keep the remaining hooks visible.
    """
    results = {}
    for start in range(0, len(sessions), 200):
        ids = [s["run_id"] for s in sessions[start:start + 200]]
        marks = ",".join("?" for _ in ids)
        sql = f"""
            WITH runs AS (
                SELECT id, id AS owner, project_id, 0 AS child FROM agent_runs WHERE id IN ({marks})
                UNION ALL
                SELECT c.id, p.id, p.project_id, 1 FROM agent_runs c
                JOIN agent_runs p ON c.parent_run_id=p.id AND c.project_id=p.project_id
                WHERE p.id IN ({marks})
            ), events AS (
                SELECT r.owner, r.child, i.id, i.uri, i.label, a.occurred_at, a.status,
                       lower(replace(replace(replace(a.event, '.', ''), '_', ''), '-', '')) AS hook,
                       lower(replace(a.tool, '_', '')) AS tool
                FROM runs r JOIN activity_actions a ON a.run_id=r.id AND a.project_id=r.project_id
                JOIN action_items x ON x.action_id=a.id AND x.relation='affected'
                JOIN activity_items i ON i.id=x.item_id AND i.project_id=r.project_id AND i.kind='file'
            ), classified AS (
                SELECT *, CASE
                    WHEN status='failed' OR hook='posttoolusefailure' THEN 'failed'
                    WHEN status!='completed' THEN 'other'
                    WHEN hook='afterfileedit' THEN 'edit'
                    WHEN hook NOT IN ('posttooluse','aftertool','toolexecuteafter') THEN 'other'
                    WHEN tool IN ('read','readfile','readmanyfiles','viewfile') THEN 'read'
                    WHEN tool IN ('edit','multiedit','write','writefile','editfile','applypatch',
                                  'replace','notebookedit','createfile') THEN 'edit'
                    ELSE 'other' END AS category
                FROM events
            ), ranked AS (
                SELECT owner, id, uri, label, count(*) AS touches, max(occurred_at) AS latest,
                       sum(category='read') AS reads, sum(category='edit') AS edits,
                       sum(category='failed') AS failed, sum(category='other') AS other,
                       sum(child) AS subagent_touches,
                       row_number() OVER (PARTITION BY owner ORDER BY count(*) DESC, max(occurred_at) DESC, id) AS pos
                FROM classified GROUP BY owner, id
            )
            SELECT * FROM ranked WHERE pos <= 8 ORDER BY owner, pos
        """
        for row in _rows(database, sql, tuple(ids + ids)):
            results.setdefault(row["owner"], []).append(row)
    return results


def build_board(home: str | Path | None = None, *, project: str | None = None, days: int | None = 7,
                limit: int = 30, hide_noise: bool = True) -> dict:
    """Return the newest ``limit`` main AI sessions in the window, with what each one is linked to.

    Sessions from folders that are not registered HoloCore projects (for example an AI
    client's own working folders) are counted in ``unregistered_sessions`` but not shown.
    """
    manager = HomeManager(home)
    database = HomeLayout(manager.home).memories / "animus.db"
    worlds = [row for row in manager.list_worlds()["worlds"] if row.get("id")]
    by_id = {str(row["id"]): row for row in worlds}

    def project_for(project_id: str, cwd: str) -> str:
        if project_id in by_id:
            return project_id
        match = next((str(row["id"]) for row in worlds if row.get("root") and cwd and _same_path(row["root"], cwd)), None)
        return match or project_id

    since = None
    if days:
        since = (datetime.now(timezone.utc) - timedelta(days=int(days))).isoformat()
    sql = ("SELECT r.id, r.project_id, r.agent, r.model, r.status, r.started_at, r.updated_at, r.metadata, "
           "(SELECT COUNT(*) FROM activity_actions a WHERE a.run_id=r.id) AS actions, "
           "(SELECT COUNT(*) FROM agent_runs c WHERE c.parent_run_id=r.id) AS subagents "
           "FROM agent_runs r WHERE r.parent_run_id IS NULL")
    values: list = []
    if since:
        sql += " AND r.updated_at >= ?"
        values.append(since)
    sql += " ORDER BY r.updated_at DESC"
    sessions, links, unregistered = [], [], 0
    for row in _rows(database, sql, tuple(values)):
        meta = _metadata(row["metadata"])
        owner = project_for(str(row["project_id"]), str(meta.get("cwd") or ""))
        if project and owner != project:
            continue
        if owner not in by_id:
            unregistered += 1
            continue
        sessions.append({"id": f"session:{row['id']}", "run_id": row["id"], "project": owner,
                         "agent": row["agent"], "model": row["model"], "status": row["status"],
                         "started_at": row["started_at"], "updated_at": row["updated_at"],
                         "actions": row["actions"], "subagents": row["subagents"], "title": "",
                         "transcript": str(meta.get("transcript_path") or ""), "cwd": str(meta.get("cwd") or "")})
        if len(sessions) >= max(1, int(limit)):
            break

    memories, files = [], {}
    activity = _file_activity(database, sessions)
    for session in sessions:
        links.append({"source": f"project:{session['project']}", "target": session["id"]})
        transcript = session.pop("transcript")
        if transcript:
            source = f"{session['agent']}:{transcript}"
            earliest = _rows(database, "SELECT d.title, d.content FROM diary_provenance p JOIN diary d ON d.id=p.diary_id "
                             "WHERE d.world_id=? AND p.source_ref=? ORDER BY d.occurred_at LIMIT 6",
                             (session["project"], source))
            # Skip injected instruction files such as "# AGENTS.md instructions ...".
            titles = [_title(activity_label(dict(row))) for row in earliest]
            session["title"] = next((title for title in titles if title and not title.startswith(("#", "<"))), "")
            # Every "<source>#..." reference, as an index range: '$' is the character after '#'.
            # Transcript paths can be reused across projects. Keep the indexed lookup scoped.
            span = (session["project"], source + "#", source + "$")
            within = "p.world_id=? AND p.source_ref >= ? AND p.source_ref < ?"
            found = _rows(database, "SELECT DISTINCT s.id, s.content, s.created_at, "
                          "json_extract(s.metadata, '$.memory_kind') AS kind FROM provenance p "
                          f"JOIN shards s ON s.id=p.shard_id AND s.world_id=p.world_id WHERE {within} "
                          "ORDER BY s.created_at DESC LIMIT 40", span)
            kept = [row for row in found if not (hide_noise and is_noise(row["content"]))][:MEMORIES_PER_SESSION]
            counted = _rows(database, f"SELECT COUNT(DISTINCT shard_id) FROM provenance p WHERE {within}", span)
            session["memories"] = counted[0][0] if counted else 0  # No memories table yet.
            for row in kept:
                memories.append(_memory(row, session["project"], session["id"]))
                links.append({"source": session["id"], "target": f"memory:{row['id']}"})
        for row in activity.get(session["run_id"], []):
            uri = str(row["uri"])
            base = session["cwd"] or str(by_id.get(session["project"], {}).get("root") or "")
            path = uri if PureWindowsPath(uri).is_absolute() or not base else str(PureWindowsPath(base) / uri)
            key = f"file:{row['id']}"
            entry = files.setdefault(key, {"id": key, "project": session["project"], "label": row["label"],
                                           "uri": uri, "path": path, "touches": 0})
            entry["touches"] += row["touches"]
            counts = {k: row[k] for k in ("reads", "edits", "failed", "other", "subagent_touches")}
            for name, count in counts.items():
                entry[name] = entry.get(name, 0) + count
            entry["latest"] = max(entry.get("latest", ""), row["latest"])
            links.append({"source": session["id"], "target": key, "latest": row["latest"], **counts})
        session.pop("cwd")

    # An opened project shows every file in its Code Map, not only the files sessions touched.
    mapped_total = 0
    if project in by_id and world_kind(by_id[project]) == "project":
        mapped, mapped_total = _mapped_files(manager, by_id[project], files)
        files.update(mapped)
    elif not project:
        # The overview shows a sample of every project's files too, so each project is a cluster.
        for world in by_id.values():
            if world_kind(world) == "project":
                mapped, total = _mapped_files(manager, world, files, OVERVIEW_FILES_PER_PROJECT, spread=True)
                files.update(mapped)
                mapped_total += total

    # Every registered home is listed, even without sessions in the window, so a
    # project can be opened before an AI app has worked in it.
    shown = {project} if project else set(by_id) | {session["project"] for session in sessions}
    seen = {item["id"] for item in memories}
    for owner in sorted(shown):
        sql = ("SELECT id, content, created_at, json_extract(metadata, '$.memory_kind') AS kind FROM shards "
               "WHERE world_id=?" + (" AND created_at >= ?" if since else "") + " ORDER BY created_at DESC LIMIT 40")
        rows = _rows(database, sql, (owner, since) if since else (owner,))
        kept = [row for row in rows if f"memory:{row['id']}" not in seen
                and not (hide_noise and is_noise(row["content"]))][:MEMORIES_PER_PROJECT]
        for row in kept:
            memories.append(_memory(row, owner, None))
            links.append({"source": f"project:{owner}", "target": f"memory:{row['id']}"})

    counts, latest = {}, {}
    for row in _rows(database, "SELECT project_id, COUNT(*), MAX(updated_at) FROM agent_runs "
                               "WHERE parent_run_id IS NULL GROUP BY project_id"):
        counts[row[0]], latest[row[0]] = row[1], row[2]
    projects = []
    order = {"project": 0, "workspace": 1, "topic": 2}
    sort_key = lambda item: (order[world_kind(by_id.get(item, {}))], str(by_id.get(item, {}).get("name") or item).casefold())
    for owner in sorted(shown, key=sort_key):
        row = by_id.get(owner, {})
        projects.append({"id": f"project:{owner}", "project": owner, "name": str(row.get("name") or owner),
                         "kind": world_kind(row),
                         "root": str(row.get("root") or ""), "registered": owner in by_id,
                         "sessions": sum(1 for item in sessions if item["project"] == owner),
                         "all_sessions": counts.get(owner, 0), "last_activity": latest.get(owner)})
    return {"format": FORMAT, "version": FORMAT_VERSION, "generated_at": datetime.now(timezone.utc).isoformat(),
            "home": str(manager.home), "database_found": database.is_file(),
            "filters": {"project": project, "days": days, "limit": limit, "hide_noise": hide_noise},
            "project_choices": [{"id": str(row["id"]), "name": str(row.get("name") or row["id"]), "kind": world_kind(row)}
                                for row in sorted(worlds, key=lambda row: sort_key(str(row["id"])))],
            "unregistered_sessions": unregistered, "projects": projects, "sessions": sessions, "memories": memories,
            "files": sorted(files.values(), key=lambda item: (-item["touches"], item["label"].casefold())),
            "mapped_files": {"shown": sum(1 for item in files.values() if not item["touches"]), "total": mapped_total},
            "links": links}


def _code_map_files(graph: Path) -> list[str]:
    """The file sources in a Code Map, sorted; re-read only when graph.json changes."""
    try:
        mtime = graph.stat().st_mtime
    except OSError:
        return []
    cached = _CODE_MAP_FILES.get(str(graph))
    if cached and cached[0] == mtime:
        return cached[1]
    try:
        nodes = json.loads(graph.read_text(encoding="utf-8")).get("nodes", [])
    except (OSError, ValueError):
        return []
    sources = sorted({str(node.get("source_file") or "") for node in nodes if node.get("kind") == "file"} - {""},
                     key=str.casefold)
    _CODE_MAP_FILES[str(graph)] = (mtime, sources)
    return sources


def _mapped_files(manager: HomeManager, world: dict, touched: dict, limit: int = MAPPED_FILES_LIMIT,
                  spread: bool = False) -> tuple[dict, int]:
    """Files in a project's Code Map that no shown session touched, up to limit.

    With spread, the files are sampled evenly across the sorted list instead of taken from its start."""
    root = PureWindowsPath(str(world.get("root") or ""))
    graph = manager.code_map(Path(str(world.get("storage") or manager.projects / str(world["id"])))) / "graph.json"
    sources = _code_map_files(graph)
    if not sources:
        return {}, 0
    seen = {os.path.normcase(str(item["path"])) for item in touched.values()}
    found = {}
    for source in sources:
        path = str(root / source) if not PureWindowsPath(source).is_absolute() else source
        if os.path.normcase(path) in seen:
            continue
        key = f"file:map:{world['id']}:{source}"
        found[key] = {"id": key, "project": str(world["id"]), "label": PureWindowsPath(source).name, "uri": source,
                      "path": path, "touches": 0, "mapped": True}
    items = list(found.items())
    if spread and len(items) > limit:
        items = [items[i*len(items)//limit] for i in range(limit)]
    return dict(items[:limit]), len(found)
