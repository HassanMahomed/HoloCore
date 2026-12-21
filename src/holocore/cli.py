from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

from . import __version__
from .archive_promote import promote_sources
from .archive_source import sync_archive_source
from .config import Config
from .engine import HoloCoreEngine
from .home import HomeManager
from .layout import format_paths, world_paths
from .lifecycle import installation_check, sync_all, uninstall_tool, update_install
from .memories import MemoryStore
from .memory_collection import CollectionOptions, MemoryCollector

PLATFORMS = ("claude", "codex", "gemini", "cursor", "opencode", "generic")


def _platform_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--platform", action="append", choices=PLATFORMS, help="Configure only this AI client (repeatable). Default: all clients.")
    parser.add_argument("-y", "--yes", action="store_true", help="Connect every detected AI client without prompting")


def _selected_platforms(explicit: list[str] | None, assume_yes: bool) -> list[str]:
    if explicit:
        return list(dict.fromkeys(explicit))
    from .install import detect_installed_clients

    detected = detect_installed_clients()
    available = [name for name, detail in detected.items() if detail["installed"]]
    if assume_yes or not sys.stdin.isatty():
        return available
    if not available:
        print("No supported AI clients were detected. HoloCore will install its local data folders only.")
        return []
    print("Detected AI clients:")
    selected: list[str] = []
    for name in available:
        evidence = ", ".join(str(item) for item in detected[name]["evidence"])
        try:
            answer = input(f"  Connect {name.title()}? [Y/n] ({evidence}) ").strip().casefold()
        except EOFError:
            # Redirected or headless callers cannot answer a prompt. Preserve
            # the documented default and select the clients already detected.
            return available
        if answer in {"", "y", "yes"}:
            selected.append(name)
    return selected


def _selected_home(explicit: str | None) -> Path:
    manager = HomeManager(explicit)
    if explicit or manager.pointer_path.exists():
        return manager.home
    default = manager.default_home
    if sys.stdin.isatty():
        answer = input(f"Where should HoloCore store the shared second brain? [{default}] ").strip()
        return Path(answer).expanduser().resolve() if answer else default
    return default


def _format_setup(value: dict) -> str:
    paths = value["paths"]
    atlas = value["atlas"]
    return f"""HoloCore is ready.

Project
  {value['world']}

Your data
  HoloCore Home             {paths['home']}
  Shared knowledge vault    {paths['archive']}
  This project's knowledge  {paths['world_archive']}
  Code map                  {paths['atlas_json']} ({atlas['nodes']} items)
  Code map visual           {paths['atlas_html']}
  Memories                  {paths['memory_shards']}
  Raw chat audit            {paths['raw_chats']}
  Source Inbox              {paths['ingest_inbox']}
  Immutable raw sources     {paths['raw_sources']}

AI access
  One shared connection bundle  {paths['home']}/Connections
  MCP tools accept the active project root, so clients connect once at user scope.
  Project-local connection, skill, hook, and policy copies are no longer generated.

Obsidian is optional. To use it, open this folder as a vault:
  {paths['archive']}

Full local guide:
  {paths['start_here']}"""


def _format_connect(value: dict) -> str:
    changed = len(value.get("created", [])) + len(value.get("updated", []))
    warnings = value.get("warnings", [])
    suffix = "\n\nWarnings:\n  " + "\n  ".join(warnings) if warnings else ""
    return f"""HoloCore's shared AI connection bundle is ready ({changed} files created or repaired).

Claude Code
  Shared config: {value['paths']['claude_mcp']}
  Link this once at user scope, then pass the active World root to HoloCore tools.

Codex
  Shared config: {value['paths']['codex_mcp']}
  Skills: {value['paths']['codex_skills']}
  Link this once at user scope, then invoke $holocore-search.{suffix}"""


def _format_status(value: dict) -> str:
    ready = value["readiness"]["ready"]
    claude = value["integrations"]["claude"]
    codex = value["integrations"]["codex"]
    model = value["local_model"]
    model_text = model["mode"] if not model.get("model") else f"{model['mode']} · {model['model']}"
    secrets = value.get("stored_secrets")
    secrets_text = "" if secrets is None else (
        "\n\nStored secrets:  none found" if not secrets["total"] else
        f"\n\nStored secrets:  {secrets['memories']} memories, {secrets['timeline_entries']} timeline entries and "
        f"{secrets['chat_history_files']} chat history files contain something shaped like a credential.\n"
        "                 Nothing was removed. Run `holocore --json doctor` for memory ids, then forget the ones you want gone."
    )
    return f"""HoloCore {'is ready' if ready else 'needs attention'}.

Project:         {value['world']}
Knowledge:       {value['paths']['archive']}
Code map:        {value['paths']['atlas_json']} ({'fresh' if value['atlas'].get('fresh') else 'missing or stale'})
Memories:        {value['paths']['memory_shards']}
Local model:     {model_text}

AI connections
  Claude Code: {'connected' if claude['connected'] else claude['detail']} · capture {'on' if claude['capture'] else 'off'} · {claude['slash_commands']} slash commands · {claude['skills']} skills
  Codex:       {'connected' if codex['connected'] else codex['detail']} · capture {'on' if codex['capture'] else 'off'} · {codex['skills']} skills

Run `holocore paths` for every location or `holocore connect` to repair AI connections.""" + secrets_text


def _open_folder(path: Path) -> None:
    if os.name == "nt":
        os.startfile(path)  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path)])


def main() -> int:
    parser = argparse.ArgumentParser(prog="holocore", description="Unified local knowledge engine")
    parser.add_argument("--version", action="version", version=__version__)
    parser.add_argument("--root", default=".", help="Project directory (default: current directory)")
    parser.add_argument("--json", action="store_true", help="Print stable machine-readable JSON")
    sub = parser.add_subparsers(dest="command", required=True)

    setup = sub.add_parser("setup", help="Set up a Project and connect detected AI clients")
    setup.add_argument("path", nargs="?")
    setup.add_argument("--git", action="store_true", help="Initialize Git if needed (off by default)")
    setup.add_argument("--home", help="Shared HoloCore Home directory; first setup prompts when omitted")
    _platform_options(setup)
    init = sub.add_parser("init", help="Initialize storage and integrations without building Atlas")
    init.add_argument("path", nargs="?")
    init.add_argument("--no-git", action="store_true")
    init.add_argument("--home", help="Shared HoloCore Home directory")
    _platform_options(init)
    connect = sub.add_parser("connect", help="Install or repair AI client connections")
    connect.add_argument("path", nargs="?")
    connect.add_argument("--home", help="Shared HoloCore Home directory")
    _platform_options(connect)
    sub.add_parser("paths", help="Show every HoloCore data and integration location")
    sub.add_parser("open-archive", aliases=["open-knowledge"], help="Open the visible Knowledge vault")
    migration = sub.add_parser("migrate-layout", help="Rename legacy Home folders while preserving compatibility paths")
    migration.add_argument("--home", help="Shared HoloCore Home directory")
    migration.add_argument("--apply", action="store_true", help="Apply the in-place folder rename (default is preview)")
    sub.add_parser("status")
    sub.add_parser("detect-clients", help="Find supported AI clients installed on this computer")
    sub.add_parser("connections", help="Show which installed AI clients are connected to HoloCore")
    desktop = sub.add_parser("desktop", help="Open the native HoloCore control centre")
    desktop.add_argument("--home", help="HoloCore Home folder")
    console = sub.add_parser("console", help="Open the local HoloCore browser Console")
    console.add_argument("--port", type=int, default=0, help="Local port (0 chooses a free port)")
    console.add_argument("--no-open", action="store_true", help="Print the URL without opening a browser")
    console.add_argument("--export", action="store_true", help="Write Home\\Console\\console.html and exit")
    setup_ui = sub.add_parser("setup-ui", help="Open the local first-run setup wizard")
    setup_ui.add_argument("--home", help="Initial HoloCore Home folder shown in the wizard")
    setup_ui.add_argument("--project", help="Initial project folder shown in the wizard")
    setup_ui.add_argument("--port", type=int, default=0, help="Local port (0 chooses a free port)")
    setup_ui.add_argument("--no-open", action="store_true", help="Print the URL without opening a browser")
    sub.add_parser("doctor")
    models = sub.add_parser("models", help="Discover, configure, or inspect optional local models")
    models_sub = models.add_subparsers(dest="models_command", required=True)
    models_discover = models_sub.add_parser("discover", help="Find supported model runtimes on loopback")
    models_discover.add_argument("--base-url", help="Optional loopback Ollama origin")
    models_sub.add_parser("status", help="Show the active extraction mode and local-model health")
    models_configure = models_sub.add_parser("configure", help="Select one installed local model for HoloCore Home")
    models_configure.add_argument("--provider", choices=("ollama",), required=True)
    models_configure.add_argument("--model", required=True)
    models_configure.add_argument("--base-url", help="Optional loopback Ollama origin")
    models_sub.add_parser("clear", help="Remove the Home-level model selection and use deterministic extraction")
    home_command = sub.add_parser("home", help="Show or select the shared HoloCore Home")
    home_command.add_argument("path", nargs="?")
    home_command.add_argument("--path", dest="home_path", help="Shared HoloCore Home directory (alternative to the positional path)")
    sub.add_parser("worlds", aliases=["projects"], help="List projects linked to HoloCore Home")
    global_graph = sub.add_parser("global-graph", help="Build one code map across registered projects")
    global_graph.add_argument("--output")
    obsidian_vault = sub.add_parser("obsidian-vault", help="Build the Obsidian vault view of all registered Worlds")
    obsidian_vault.add_argument("--output", help="Optional output folder; defaults to HoloCore Obsidian Vault in Home")
    board = sub.add_parser("board", help="Print the flow board data (projects, AI sessions, memories, files) as JSON")
    board.add_argument("--home", help="HoloCore Home folder (default: the selected Home)")
    board.add_argument("--project", help="Only this registered project id")
    board.add_argument("--days", type=int, default=7, help="Sessions active in the last N days (0 = all time)")
    board.add_argument("--limit", type=int, default=30, help="Most recent sessions to include")
    board.add_argument("--show-noise", action="store_true", help="Include short or mechanical memory fragments")
    board.add_argument("--watch", action="store_true", help="Stream changed board snapshots as UTF-8 JSON lines")
    board.add_argument("--stop-on-eof", action="store_true", help=argparse.SUPPRESS)
    obsidian_plugin = sub.add_parser("obsidian-plugin", help="Install or remove the HoloCore board plugin in Obsidian vaults")
    plugin_sub = obsidian_plugin.add_subparsers(dest="plugin_command", required=True)
    plugin_sub.add_parser("vaults", help="List Obsidian vaults on this computer and whether the plugin is installed")
    plugin_sub.add_parser("install", help="Install the plugin into a vault").add_argument("--vault", required=True)
    plugin_sub.add_parser("uninstall", help="Remove the plugin from a vault").add_argument("--vault", required=True)
    folders = sub.add_parser("project-folders", help="Folders whose subfolders are projects, registered automatically when an AI app works in them")
    folders_sub = folders.add_subparsers(dest="folders_command", required=True)
    folders_sub.add_parser("list", help="Show the project folders")
    folders_sub.add_parser("add", help="Add a project folder, such as C:\\Projects").add_argument("path")
    folders_sub.add_parser("remove", help="Stop treating a folder as a project folder").add_argument("path")
    watch = sub.add_parser("watch", help="Automatically refresh every World and the Obsidian vault")
    watch.add_argument("--home", help="Shared HoloCore Home directory")
    watch.add_argument("--interval", type=float, default=30.0, help="Polling interval in seconds (default: 30)")
    watch.add_argument("--once", action="store_true", help="Run one change check and exit")
    watch.add_argument("--install", action="store_true", help="Install an automatic Windows logon task")
    watch.add_argument("--uninstall", action="store_true", help="Remove the automatic Windows logon task")
    backup = sub.add_parser("backup", help="Back up, check, restore, or schedule backups of the HoloCore Home")
    backup.add_argument("--home", help="HoloCore Home folder (default: the selected Home)")
    backup_sub = backup.add_subparsers(dest="backup_command", required=True)
    backup_sub.add_parser("create", help="Write a backup zip").add_argument("--to", required=True, help="Folder to save it in")
    backup_sub.add_parser("check", help="Verify a backup and show what restoring it would change").add_argument("file")
    backup_restore = backup_sub.add_parser("restore", help="Restore a backup (saves a safety backup first)")
    backup_restore.add_argument("file")
    backup_restore.add_argument("--yes", action="store_true", help="Confirm replacing the Home's data")
    backup_schedule = backup_sub.add_parser("schedule", help="Back up automatically with Windows Task Scheduler")
    backup_schedule.add_argument("--folder", required=True)
    backup_schedule.add_argument("--daily", action="store_true", help="Daily instead of weekly")
    backup_schedule.add_argument("--day", default="SUN", help="Day for weekly backups (MON-SUN)")
    backup_schedule.add_argument("--time", default="20:00", help="24-hour time, e.g. 20:00")
    backup_schedule.add_argument("--keep", type=int, default=4, help="Scheduled backups to keep")
    backup_sub.add_parser("unschedule", help="Stop scheduled backups (existing backups are kept)")
    backup_sub.add_parser("status", help="Show the schedule and the last scheduled run")
    sync_all_command = sub.add_parser("sync-all", help="Reconcile every registered Project")
    sync_all_command.add_argument("--detected", action="store_true", help="Connect only AI clients detected on this computer")
    sync_all_command.add_argument("-y", "--yes", action="store_true", help="Accept all detected AI clients without prompting")
    sync_all_command.add_argument("--regenerate", action="store_true", help="Replace generated legacy command names with the current plain-language interfaces")
    update = sub.add_parser("update", help="Update HoloCore and reconcile every World")
    update.add_argument("--no-sync", action="store_true", help="Only update the CLI; skip the potentially lengthy World/Atlas reconciliation")
    update.add_argument("-y", "--yes", action="store_true", help="Connect every detected AI client without prompting")
    auto_update = sub.add_parser("auto-update", help="Enable, disable, check, or inspect lightweight session-driven updates")
    auto_group = auto_update.add_mutually_exclusive_group()
    auto_group.add_argument("--enable", action="store_true")
    auto_group.add_argument("--disable", action="store_true")
    auto_group.add_argument("--check-now", action="store_true")
    sub.add_parser("install-check", help="Show installed version and safe upgrade/uninstall commands")
    sub.add_parser("uninstall", help="Uninstall the HoloCore CLI while preserving project and Home data")
    cleanup = sub.add_parser("cleanup", help="Safely remove legacy HoloCore files from this project")
    cleanup.add_argument("--apply", action="store_true", help="Actually remove verified legacy artifacts")
    search = sub.add_parser("search"); search.add_argument("query"); search.add_argument("--world")
    context = sub.add_parser("context", help="Collect a compact, cited brief for the active project.")
    context.add_argument("query")
    context.add_argument("--max-chars", type=int, default=1600, help="Evidence budget including citations (256–12000).")
    research = sub.add_parser("research", help="Build a scoped research evidence brief"); research.add_argument("question"); research.add_argument("--sector")
    architecture = sub.add_parser("architecture", help="Build a scoped architecture evidence brief"); architecture.add_argument("question"); architecture.add_argument("--sector")
    sub.add_parser("code-map-refresh", aliases=["atlas-refresh"], help="Refresh the project Code Map")
    sub.add_parser("code-map-html", aliases=["atlas-html"], help="Generate the interactive Code Map view"); sub.add_parser("code-map-view", aliases=["atlas-view"], help="Generate and open the Code Map view")
    atlas_search = sub.add_parser("code-map-search", aliases=["atlas-search"]); atlas_search.add_argument("query")
    atlas_explain = sub.add_parser("code-map-explain", aliases=["atlas-explain"]); atlas_explain.add_argument("query")
    atlas_path = sub.add_parser("code-map-path", aliases=["atlas-path"]); atlas_path.add_argument("source"); atlas_path.add_argument("target"); atlas_path.add_argument("--max-depth", type=int)
    atlas_affected = sub.add_parser("code-map-affected", aliases=["atlas-affected"]); atlas_affected.add_argument("query"); atlas_affected.add_argument("--depth", type=int, default=2)
    atlas_neighborhood = sub.add_parser("code-map-neighborhood", aliases=["atlas-neighborhood"]); atlas_neighborhood.add_argument("query"); atlas_neighborhood.add_argument("--depth", type=int, default=1)
    atlas_export = sub.add_parser("code-map-export", aliases=["atlas-export"]); atlas_export.add_argument("output"); atlas_export.add_argument("--format", action="append", dest="formats")
    sub.add_parser("code-map-audit", aliases=["atlas-audit"])
    atlas_constellations = sub.add_parser("code-map-groups", aliases=["atlas-constellations"], help="List related Code Map groups"); atlas_constellations.add_argument("--min-size", type=int, default=2)
    mine = sub.add_parser("memory-collect", aliases=["mine", "animus-sync"]); mine.add_argument("path", nargs="?", default="."); mine.add_argument("--sector", default="project"); mine.add_argument("--mode", choices=("files", "conversations", "git"), default="files"); mine.add_argument("--ignore", action="append", default=[])
    checkpoint = sub.add_parser("memory-checkpoint", aliases=["animus-checkpoint"]); checkpoint.add_argument("--sector", default="project"); checkpoint.add_argument("--mode", choices=("files", "conversations", "git"), default="files"); checkpoint.add_argument("--source", default="")
    diary = sub.add_parser("memory-event", aliases=["diary"]); diary.add_argument("content"); diary.add_argument("--title", default=""); diary.add_argument("--sector", default="project"); diary.add_argument("--kind", default="episode"); diary.add_argument("--source", default="cli")
    timeline = sub.add_parser("memory-timeline", aliases=["timeline"]); timeline.add_argument("--sector", default=None); timeline.add_argument("--limit", type=int, default=100)
    consolidate = sub.add_parser("memory-consolidate", aliases=["consolidate"]); consolidate.add_argument("--sector", default=None)
    export = sub.add_parser("memory-export", aliases=["animus-export"]); export.add_argument("--sector", default=None); export.add_argument("--limit", type=int, default=1000)
    decks = sub.add_parser("memory-groups", aliases=["animus-decks", "animus-rooms"]); decks.add_argument("--world", default=None)
    signal = sub.add_parser("memory-track", aliases=["animus-signal", "animus-entity"]); signal.add_argument("name"); signal.add_argument("relation"); signal.add_argument("value"); signal.add_argument("--kind", default="concept"); signal.add_argument("--group", "--deck", "--room", dest="room"); signal.add_argument("--source", default="cli")
    chronicle = sub.add_parser("memory-history", aliases=["animus-chronicle", "animus-entity-timeline"]); chronicle.add_argument("--item", "--signal", "--entity", dest="entity"); chronicle.add_argument("--group", "--deck", "--room", dest="room"); chronicle.add_argument("--limit", type=int, default=100)
    remember = sub.add_parser("remember"); remember.add_argument("content"); remember.add_argument("--sector", default="general"); remember.add_argument("--source", default="")
    recall = sub.add_parser("recall"); recall.add_argument("query"); recall.add_argument("--sector")
    ingest = sub.add_parser("ingest-chat"); ingest.add_argument("file"); ingest.add_argument("--sector", default="conversations"); ingest.add_argument("--instructions", default="")
    source_ingest = sub.add_parser("ingest", help="Ingest a file, folder, or URL")
    source_ingest.add_argument("source")
    source_ingest.add_argument("--title")
    sub.add_parser("inbox-sync", help="Ingest new files from the visible World Inbox")
    sub.add_parser("archive-init")
    archive_search = sub.add_parser("archive-search"); archive_search.add_argument("query")
    archive_create = sub.add_parser("archive-create"); archive_create.add_argument("path"); archive_create.add_argument("content")
    archive_source = sub.add_parser("archive-source-sync", help="One-way sync curated Markdown into the Second Brain World")
    archive_source.add_argument("--source", required=True, help="Existing curated Markdown directory")
    promote = sub.add_parser("archive-promote", help="Generate locally reasoned entries in this World's wiki")
    promote.add_argument("--source", required=True, help="Project or documentation directory to promote")
    promote.add_argument("--scope", choices=("docs", "all"), default="docs", help="Promote documentation only (default) or all supported text")
    promote.add_argument("--dry-run", action="store_true", help="Plan changes without writing files")
    promote.add_argument("--no-summarize", action="store_true", help="Skip local-AI reasoning and preserve a deterministic excerpt")
    knowledge = sub.add_parser("knowledge", help="Search or add verified project knowledge")
    knowledge_sub = knowledge.add_subparsers(dest="knowledge_command", required=True)
    knowledge_search = knowledge_sub.add_parser("search"); knowledge_search.add_argument("query")
    knowledge_add = knowledge_sub.add_parser("add"); knowledge_add.add_argument("path"); knowledge_add.add_argument("content")
    code_map = sub.add_parser("map", help="Explore the project code map")
    map_sub = code_map.add_subparsers(dest="map_command", required=True)
    map_sub.add_parser("view")
    map_search = map_sub.add_parser("search"); map_search.add_argument("query")
    memory = sub.add_parser("memory", help="Search or add project memory")
    memory_sub = memory.add_subparsers(dest="memory_command", required=True)
    memory_search = memory_sub.add_parser("search"); memory_search.add_argument("query"); memory_search.add_argument("--area", dest="sector")
    memory_add = memory_sub.add_parser("add"); memory_add.add_argument("content"); memory_add.add_argument("--area", dest="sector", default="general"); memory_add.add_argument("--source", default="cli")
    activity = sub.add_parser("activity", help="Inspect agent activity and affected items")
    activity_sub = activity.add_subparsers(dest="activity_command", required=True)
    activity_sub.add_parser("status", help="Show recorded run, action, and item counts")
    activity_runs = activity_sub.add_parser("runs", help="List agent runs"); activity_runs.add_argument("--limit", type=int, default=100)
    activity_show = activity_sub.add_parser("show", help="Show actions in one run"); activity_show.add_argument("run_id"); activity_show.add_argument("--limit", type=int, default=500)
    activity_affected = activity_sub.add_parser("affected", help="Find activity that affected a file or directory"); activity_affected.add_argument("query"); activity_affected.add_argument("--limit", type=int, default=100)
    handoff = sub.add_parser("handoff", help="Create a bounded handoff from the latest or selected agent run")
    handoff.add_argument("run_id", nargs="?")
    handoff.add_argument("--actions", type=int, default=50)
    handoff.add_argument("--items", type=int, default=100)
    handoffs = sub.add_parser("handoffs", help="Create, claim, and track work passed between agents")
    handoffs_sub = handoffs.add_subparsers(dest="handoffs_command", required=True)
    handoff_create = handoffs_sub.add_parser("create", help="Create claimable work from an agent run")
    handoff_create.add_argument("run_id")
    handoff_create.add_argument("--title", default="")
    handoff_create.add_argument("--note", default="", help="Short next-step note; do not include credentials or prompts")
    handoff_list = handoffs_sub.add_parser("list", help="List work handed between agents")
    handoff_list.add_argument("--status", choices=("open", "claimed", "completed", "abandoned"))
    handoff_list.add_argument("--limit", type=int, default=100)
    handoff_claim = handoffs_sub.add_parser("claim", help="Claim open work and load its agent context")
    handoff_claim.add_argument("handoff_id")
    handoff_claim.add_argument("--agent", required=True)
    for outcome in ("complete", "abandon"):
        description = "Complete a claimed handoff" if outcome == "complete" else "Abandon an open or claimed handoff"
        close = handoffs_sub.add_parser(outcome, help=description)
        close.add_argument("handoff_id")
        close.add_argument("--agent", required=outcome == "complete", default="")
        close.add_argument("--reason", default="")
    runs = sub.add_parser("runs", help="Inspect recorded agent runs and actions")
    runs_sub = runs.add_subparsers(dest="runs_command", required=True)
    runs_list = runs_sub.add_parser("list"); runs_list.add_argument("--limit", type=int, default=100)
    runs_show = runs_sub.add_parser("show"); runs_show.add_argument("run_id"); runs_show.add_argument("--limit", type=int, default=500)
    sub.add_parser("activity-status", help="Show Agent Activity Ledger counts")
    capture_command = sub.add_parser("capture-hook", help=argparse.SUPPRESS); capture_command.add_argument("--client", choices=("claude", "codex", "cursor", "gemini", "opencode"), required=True)
    sub.add_parser("mcp", help=argparse.SUPPRESS)
    downgrade = sub.add_parser("memory-downgrade", help="Make the Memories database readable by an older HoloCore before rolling back")
    target = downgrade.add_mutually_exclusive_group(required=True)
    target.add_argument("--to", type=int, dest="to_schema", help="Memories schema version to return to")
    target.add_argument("--for-version", dest="for_version", help="HoloCore release you are rolling back to, e.g. 1.1.0")
    downgrade.add_argument("--apply", action="store_true", help="Make the change; without it, only show what would change")
    sub.add_parser("memory-embed", help="Store embeddings for memories that do not have one yet (needs an embedding provider)")
    eval_retrieval = sub.add_parser("eval-retrieval", help="Score search quality and speed against a fixed benchmark corpus")
    eval_retrieval.add_argument("--corpus", default="tests/fixtures/retrieval", help="Folder holding corpus.json and golden.json")
    args = parser.parse_args()
    compatibility_commands = {
        "atlas-refresh": "code-map-refresh", "atlas-html": "code-map-html", "atlas-view": "code-map-view",
        "atlas-search": "code-map-search", "atlas-explain": "code-map-explain", "atlas-path": "code-map-path",
        "atlas-affected": "code-map-affected", "atlas-neighborhood": "code-map-neighborhood",
        "atlas-export": "code-map-export", "atlas-audit": "code-map-audit", "atlas-constellations": "code-map-groups",
        "mine": "memory-collect", "animus-sync": "memory-collect", "animus-checkpoint": "memory-checkpoint",
        "diary": "memory-event", "timeline": "memory-timeline", "consolidate": "memory-consolidate",
        "animus-export": "memory-export", "animus-decks": "memory-groups", "animus-rooms": "memory-groups",
        "animus-signal": "memory-track", "animus-entity": "memory-track",
        "animus-chronicle": "memory-history", "animus-entity-timeline": "memory-history",
    }
    args.command = compatibility_commands.get(args.command, args.command)
    root = Path(getattr(args, "path", None) or args.root).resolve() if args.command in {"setup", "init", "connect"} else Path(args.root).resolve()

    if args.command == "cleanup":
        from .cleanup import cleanup_legacy
        value = cleanup_legacy(root, apply=args.apply)
        print(json.dumps(value, indent=2, default=str))
        return 0
    if args.command == "capture-hook":
        from .capture_hook import run
        try:
            payload = json.loads(sys.stdin.read() or "{}")
            run(payload if isinstance(payload, dict) else {}, args.client)
            if args.client in {"cursor", "gemini"}:
                print("{}")
            return 0
        except Exception:
            return 0
    if args.command == "mcp":
        from .mcp_server import main as mcp_main
        return mcp_main()
    if args.command == "memory-downgrade":
        # Must not build the engine: opening the store would migrate the database straight back up.
        from .memories import downgrade_database, schema_for_release
        schema = args.to_schema if args.to_schema is not None else schema_for_release(args.for_version)
        try:
            value = downgrade_database(Config.load(root=root).memory_path, schema, apply=args.apply)
        except ValueError as exc:
            parser.error(str(exc))
        if args.json:
            print(json.dumps(value, indent=2))
        elif not value.get("removes") or value.get("reason"):
            print(f"Nothing to change: {value.get('reason', 'already compatible')} (schema {value.get('from_version', '-')}).")
        else:
            verb = "Removed" if value["changed"] else "Would remove"
            print(f"Memories schema {value['from_version']} -> {value['to_version']}. {verb} rebuildable search data only:")
            print("\n".join(f"  - {item}" for item in value["removes"]))
            print(f"Backup: {value['backup']}" if value["changed"] else "Run again with --apply to make the change. Memories themselves are not touched.")
        return 0
    if args.command == "eval-retrieval":
        from .retrieval_eval import format_report, run as run_eval
        corpus = Path(args.corpus) if Path(args.corpus).is_absolute() else root / args.corpus
        if not (corpus / "corpus.json").is_file():
            parser.error(f"no benchmark corpus at {corpus}; pass --corpus <folder>")
        value = run_eval(corpus)
        print(json.dumps(value, indent=2, ensure_ascii=False) if args.json else format_report(value))
        return 0
    if args.command == "models":
        from .local_models import LocalModelManager
        config = Config.load(root=root)
        manager = LocalModelManager(config.home or HomeManager().home)
        try:
            if args.models_command == "discover":
                value = manager.discover(args.base_url)
            elif args.models_command == "status":
                value = manager.status(config.llm)
            elif args.models_command == "configure":
                value = manager.configure(args.provider, args.model, base_url=args.base_url)
            else:
                value = manager.clear()
        except ValueError as exc:
            parser.error(str(exc))
        if args.json:
            print(json.dumps(value, indent=2, ensure_ascii=False, default=str))
        elif args.models_command == "discover":
            candidate = value["candidates"][0]
            names = ", ".join(item["name"] for item in candidate["models"]) or "none"
            print(f"Ollama: {'available' if candidate['reachable'] else 'not found'}\nInstalled models: {names}\nFallback: deterministic")
        else:
            status = value.get("status", value)
            print(f"Local model: {status['mode']}\nModel: {status.get('model') or 'none'}\nFallback: {status['fallback']}")
        return 0
    if args.command == "detect-clients":
        from .install import detect_installed_clients
        value = detect_installed_clients()
        if args.json:
            print(json.dumps(value, indent=2, default=str))
        else:
            for name, detail in value.items():
                state = "detected" if detail["installed"] else "not found"
                evidence = f" ({', '.join(detail['evidence'])})" if detail["evidence"] else ""
                print(f"{name.title():10} {state}{evidence}")
        return 0
    if args.command == "connections":
        from .install import inspect_client_connections
        value = inspect_client_connections()
        if args.json:
            print(json.dumps(value, indent=2, default=str))
        else:
            for name, detail in value.items():
                print(f"{name.title():10} {detail['state']:16} {detail['detail']}")
        return 0
    if args.command == "desktop":
        from .desktop_app import launch_desktop_app
        return launch_desktop_app(project=root if args.root != "." else None, home=args.home)
    if args.command == "console":
        from .console import export_console, serve_console
        if args.export:
            print(export_console(root))
            return 0
        return serve_console(root, port=args.port, open_browser=not args.no_open)
    if args.command == "setup-ui":
        from .setup_wizard import serve_setup_wizard
        return serve_setup_wizard(
            home=args.home, project=args.project, port=args.port,
            open_browser=not args.no_open,
        )
    elif args.command == "paths":
        value = world_paths(root, Config.load(root=root))
        output = json.dumps(value, indent=2) if args.json else format_paths(value)
        print(output)
        return 0
    if args.command == "home":
        manager = HomeManager()
        selected_path = args.home_path or args.path
        value = manager.select_home(selected_path) if selected_path else {
            "home": str(manager.home), "archive": str(manager.archive), "worlds_file": str(manager.worlds_path), "selected": manager.pointer_path.exists()
        }
        print(json.dumps(value, indent=2, default=str) if args.json else f"HoloCore Home: {value['home']}\nKnowledge vault: {value['archive']}\nWorld registry: {Path(value['home']) / 'worlds.json'}")
        return 0
    if args.command == "backup":
        from . import home_backup
        home = HomeManager(args.home).home
        try:
            if args.backup_command == "create":
                value = home_backup.create_home_backup(home, args.to)
            elif args.backup_command == "check":
                value = home_backup.preview_home_restore(args.file, home)
            elif args.backup_command == "restore":
                value = home_backup.preview_home_restore(args.file, home)
                if args.yes and value["valid"]:
                    value = home_backup.restore_home_backup(args.file, home)
                elif value["valid"]:
                    value["next_step"] = "Nothing was restored. Re-run with --yes to replace this Home's data."
            elif args.backup_command == "schedule":
                value = home_backup.configure_schedule(home, folder=args.folder, frequency="daily" if args.daily else "weekly",
                                                       day=args.day, time=args.time, keep=args.keep)
            elif args.backup_command == "unschedule":
                value = home_backup.disable_schedule(home)
            else:
                value = home_backup.schedule_status(home)
        except home_backup.BackupError as exc:
            print(f"HoloCore backup: {exc}", file=sys.stderr)
            return 1
        print(json.dumps(value, indent=2, default=str))
        return 0 if value.get("valid", True) else 1
    if args.command in {"worlds", "projects"}:
        value = HomeManager().list_worlds()
        if args.json:
            print(json.dumps(value, indent=2, default=str))
        else:
            lines = [f"Registered Projects ({value['count']}):"] + [f"  {item['name']}  {item['root']}" for item in value["worlds"]]
            print("\n".join(lines))
        return 0
    if args.command == "global-graph":
        from .global_graph import build_global_graph
        manager = HomeManager()
        output = Path(args.output).expanduser() if args.output else manager.home / "global-graph" / "graph.json"
        value = build_global_graph(manager.home, output=output)
        print(json.dumps(value, indent=2, default=str) if args.json else f"Global code map written to {value['path']}")
        return 0
    if args.command == "obsidian-vault":
        from .obsidian_vault import build_obsidian_vault
        manager = HomeManager()
        value = build_obsidian_vault(manager.home, output=args.output)
        print(json.dumps(value, indent=2, default=str) if args.json else f"Obsidian vault written to {value['path']}")
        return 0
    if args.command == "board":
        from .board import build_board, stream_board
        options = dict(project=args.project, days=args.days or None, limit=args.limit, hide_noise=not args.show_noise)
        if args.watch:
            from threading import Event, Thread
            stop = Event()
            if args.stop_on_eof:
                # Obsidian owns the pipe. EOF also covers a crash of the parent process.
                def wait_for_close():
                    try:
                        while os.read(0, 1):
                            pass
                    finally:
                        stop.set()
                Thread(target=wait_for_close, daemon=True).start()
            try:
                for value in stream_board(args.home, stop=stop, **options):
                    sys.stdout.buffer.write((json.dumps(value, ensure_ascii=False) + "\n").encode("utf-8"))
                    sys.stdout.buffer.flush()
            except (BrokenPipeError, KeyboardInterrupt):
                stop.set()
            return 0
        value = build_board(args.home, **options)
        # Always UTF-8: the Obsidian plugin decodes it so, and a Windows pipe defaults to the ANSI code page.
        sys.stdout.flush()
        sys.stdout.buffer.write((json.dumps(value, ensure_ascii=False, default=str) + "\n").encode("utf-8"))
        sys.stdout.buffer.flush()
        return 0
    if args.command == "obsidian-plugin":
        from . import obsidian_plugin
        try:
            if args.plugin_command == "vaults":
                value = {"vaults": obsidian_plugin.obsidian_vaults()}
            elif args.plugin_command == "install":
                value = obsidian_plugin.install_plugin(args.vault)
            else:
                value = obsidian_plugin.uninstall_plugin(args.vault)
        except obsidian_plugin.PluginError as exc:
            print(f"HoloCore Obsidian plugin: {exc}", file=sys.stderr)
            return 1
        print(json.dumps(value, indent=2, default=str))
        return 0
    if args.command == "project-folders":
        from .project_roots import project_folders, save_project_folders
        home = HomeManager().home
        current = project_folders(home)
        if args.folders_command != "list":
            path = Path(args.path).expanduser().resolve()
            if args.folders_command == "add":
                if not path.is_dir():
                    print(f"HoloCore: {path} is not a folder", file=sys.stderr)
                    return 1
                current = save_project_folders(home, [*current, path])
            else:
                current = save_project_folders(home, [item for item in current
                                                      if os.path.normcase(str(item)) != os.path.normcase(str(path))])
        print(json.dumps({"project_folders": [str(item) for item in current]}, indent=2))
        return 0
    if args.command == "watch":
        from .obsidian_watch import (
            install_windows_task,
            uninstall_windows_task,
            watch_home,
        )
        home = HomeManager(args.home).home if args.home else HomeManager().home
        if args.uninstall:
            value = uninstall_windows_task()
        elif args.install:
            value = install_windows_task(home, interval=args.interval)
        else:
            value = {"cycles": watch_home(home, interval=args.interval, once=args.once)}
        print(json.dumps(value, indent=2, default=str) if args.json else (f"Automatic refresh installed: {value['task']}" if args.install else f"Automatic refresh removed: {value['task']}" if args.uninstall else f"Watch completed after {value['cycles']} cycle(s)."))
        return 0
    if args.command == "sync-all":
        platforms = _selected_platforms(None, args.yes or args.json) if args.detected else None
        value = sync_all(platforms=platforms, regenerate=args.regenerate)
        print(json.dumps(value, indent=2, default=str) if args.json else (
            f"Reconciled {value['updated']} of {value['count']} Projects ({value['failed']} failed)."
            + (f" Regenerated plain-language integrations and removed {len(value['regeneration']['legacy_interfaces_removed'])} legacy generated files." if args.regenerate else "")
        ))
        return 0
    if args.command == "update":
        value = update_install(reconcile=False)
        detected_platforms = [] if value.get("update_queued") else _selected_platforms(None, args.yes or args.json)
        reconciliation = None if args.no_sync or value.get("update_queued") else sync_all(platforms=detected_platforms)
        value["detected_platforms"] = detected_platforms
        value["reconciliation"] = reconciliation
        if args.json:
            print(json.dumps(value, indent=2, default=str))
        elif value.get("update_queued"):
            print("HoloCore update queued. It will install and rescan AI clients after this process exits.")
        elif reconciliation is None:
            print("HoloCore updated. World reconciliation skipped. Run `holocore sync-all` when ready.")
        else:
            print(f"HoloCore updated. Reconciled {reconciliation['updated']} of {reconciliation['count']} Worlds.")
        return 0
    if args.command == "auto-update":
        from .auto_update import configure as configure_auto_update
        from .auto_update import maybe_check
        from .auto_update import status as auto_update_status
        home = HomeManager().home
        if args.enable:
            value = configure_auto_update(home, enabled=True)
        elif args.disable:
            value = configure_auto_update(home, enabled=False)
        elif args.check_now:
            value = maybe_check(home, current_version=__version__, force=True)
        else:
            value = auto_update_status(home)
        print(json.dumps(value, indent=2, default=str) if args.json else (
            "Automatic updates enabled. HoloCore will check at most once per day during active sessions." if args.enable
            else "Automatic updates disabled." if args.disable
            else f"Automatic updates: {'enabled' if value['enabled'] else 'disabled'} | latest: {value.get('latest_version') or 'not checked'}"
        ))
        return 0
    if args.command == "install-check":
        value = installation_check()
        print(json.dumps(value, indent=2) if args.json else f"Installed HoloCore: {value['installed_version']}\nUpdate: {value['upgrade_command']}\nUninstall: {value['uninstall_command']}\nProject and Home data are preserved.")
        return 0
    if args.command == "uninstall":
        value = uninstall_tool()
        message = (
            "HoloCore native uninstall will complete after this process exits. Project and Home data will be preserved."
            if value.get("uninstall_queued")
            else "HoloCore CLI uninstalled. Project and Home data were preserved."
        )
        print(json.dumps(value, indent=2) if args.json else message)
        return 0
    if args.command in {"open-archive", "open-knowledge"}:
        config = Config.load(root=root)
        from .folder_layout import HomeLayout
        archive = HomeLayout(config.home).knowledge if config.home else config.vault
        if not archive.is_dir():
            parser.error(f"Archive does not exist yet: {archive}. Run `holocore setup` first.")
        _open_folder(archive)
        value = {"opened": str(archive)}
        print(json.dumps(value, indent=2) if args.json else f"Opened Knowledge vault: {archive}")
        return 0
    if args.command == "migrate-layout":
        from .folder_layout import migrate_home
        try:
            value = migrate_home(args.home or str(HomeManager().home), apply=args.apply)
        except RuntimeError as exc:
            parser.error(str(exc))
        print(json.dumps(value, indent=2) if args.json else (
            f"Folder migration {'completed' if value.get('applied') else 'previewed'}.\n"
            f"Home: {value['home']}\n"
            f"Moves: {len(value['moves'])}\n"
            + (f"Compatibility aliases: {value.get('aliases', 0)}\nJournal: {value.get('journal')}" if value.get('applied') else "Run `holocore migrate-layout --apply` to apply these renames.")
        ))
        return 0

    engine = HoloCoreEngine(root)
    if args.command == "setup": value = engine.setup(git=args.git, platforms=_selected_platforms(args.platform, args.yes or args.json), home=_selected_home(args.home))
    elif args.command == "init": value = engine.initialize(git=not args.no_git, platforms=_selected_platforms(args.platform, args.yes or args.json), home=_selected_home(args.home))
    elif args.command == "connect": value = engine.connect(platforms=_selected_platforms(args.platform, args.yes or args.json), home=_selected_home(args.home))
    elif args.command == "status": value = engine.status()
    elif args.command == "doctor": value = {**engine.status(), "stored_secrets": engine.scan_secrets()}
    elif args.command == "search": value = [r.__dict__ for r in engine.search(args.query, args.world)]
    elif args.command == "context":
        try:
            value = engine.context(args.query, args.max_chars)
        except ValueError as exc:
            parser.error(str(exc))
    elif args.command == "memory-embed": value = engine.embed_memories()
    elif args.command in {"research", "architecture"}:
        from .guided_workflows import run_guided_workflow
        value = run_guided_workflow(root, kind=args.command, question=args.question, sector=args.sector)
    elif args.command == "code-map-refresh": value = engine.refresh()
    elif args.command in {"code-map-html", "code-map-view"}:
        atlas = engine.ensure_atlas()
        html = Path(atlas["html"])
        if args.command == "code-map-view":
            import webbrowser
            webbrowser.open(html.resolve().as_uri())
        value = {**atlas, "html": str(html), "opened": args.command == "code-map-view"}
    elif args.command == "code-map-search": value = engine.router.atlas.search(args.query)
    elif args.command == "code-map-explain": value = engine.router.atlas.explain(args.query)
    elif args.command == "code-map-path": value = engine.router.atlas.shortest_path(args.source, args.target, max_depth=args.max_depth)
    elif args.command == "code-map-affected": value = engine.router.atlas.affected(args.query, depth=args.depth)
    elif args.command == "code-map-neighborhood": value = engine.router.atlas.neighborhood(args.query, depth=args.depth)
    elif args.command == "code-map-audit": value = engine.router.atlas.audit()
    elif args.command == "code-map-groups": value = engine.router.atlas.constellations(min_size=args.min_size)
    elif args.command == "code-map-export":
        from .atlas_exports import export_atlas
        value = export_atlas(engine.router.atlas, args.output, args.formats)
    elif args.command in {"memory-collect", "memory-checkpoint", "memory-event", "memory-timeline", "memory-consolidate", "memory-export", "memory-groups", "memory-track", "memory-history"}:
        config = Config.load(root=root); memories = MemoryStore(config.memory_path); world = config.world_id or root.name
        memories.create_world(world, root.name, {"root": str(root)})
        if getattr(args, "sector", None): memories.create_sector(world, args.sector)
        if args.command == "memory-groups": value = [deck.__dict__ for deck in memories.decks(world=world)]
        elif args.command == "memory-track": value = memories.record_signal_chronicle(args.name, args.relation, args.value, world=world, kind=args.kind, room=args.room, source_ref=args.source).__dict__
        elif args.command == "memory-history": value = [event.__dict__ for event in memories.signal_chronicle(world=world, entity=args.entity, room=args.room, limit=args.limit)]
        elif args.command == "memory-collect":
            path = Path(args.path).resolve()
            value = MemoryCollector(memories).collect(CollectionOptions(mode=args.mode, world=world, sector=args.sector, root=path, ignore=tuple(args.ignore) or CollectionOptions().ignore))
        elif args.command == "memory-checkpoint":
            source = args.source or str(root.resolve()); value = memories.get_checkpoint(world=world, sector=args.sector, mode=args.mode, source_ref=source)
        elif args.command == "memory-event": value = memories.record_diary(args.content, world=world, sector=args.sector, title=args.title, kind=args.kind, source_ref=args.source)
        elif args.command == "memory-timeline": value = memories.timeline(world=world, sector=args.sector, limit=args.limit)
        elif args.command == "memory-consolidate": value = memories.consolidate(world=world, sector=args.sector)
        else:
            diary = [{"id": row.id, "world_id": row.world_id, "sector_id": row.sector_id,
                      "occurred_at": row.occurred_at, "title": row.title, "content": row.content,
                      "kind": row.kind, "metadata": dict(row.metadata),
                      "provenance": [p.__dict__ for p in row.provenance]}
                     for row in memories.timeline(world=world, sector=args.sector, limit=args.limit)]
            # Export both the episodic timeline and distilled memory so an AI
            # client can consume one scoped Memories payload.
            shards = [{"id": row.id, "world_id": row.world_id, "sector_id": row.sector_id,
                       "content": row.content, "route_hint": row.route_hint,
                       "metadata": dict(row.metadata), "created_at": row.created_at,
                       "updated_at": row.updated_at, "kind": "memory_shard"}
                      for row in memories.shards(world=world, sector=args.sector)][-args.limit:]
            value = diary + shards
    elif args.command == "remember": value = engine.remember(args.content, args.sector, args.source)
    elif args.command == "recall":
        engine.router.ensure_memory_scope()
        value = [r.__dict__ for r in engine.router.memories.search(args.query, world=engine.router.world_id, sector=args.sector)]
    elif args.command == "ingest-chat":
        from .conversation_import import ConversationImporter
        imported = ConversationImporter().import_file(args.file)
        value = engine.ingest_chat(imported["messages"], sector=args.sector, source=str(Path(args.file).resolve()), custom_instructions=args.instructions)
        value["provider"] = imported["provider"]
        value["message_count"] = imported["message_count"]
    elif args.command == "ingest": value = engine.ingest_source(args.source, title=args.title)
    elif args.command == "inbox-sync": value = engine.sync_inbox()
    elif args.command == "archive-init": value = engine.router.archive.init_vault()
    elif args.command == "archive-search": value = engine.router.archive.search(args.query)
    elif args.command == "archive-create": value = engine.router.archive.create(args.path, args.content)
    elif args.command == "archive-source-sync": value = sync_archive_source(args.source, HomeManager().home)
    elif args.command == "archive-promote":
        config = Config.load(root=root)
        value = promote_sources(
            args.source,
            config.vault,
            scope=args.scope,
            summarize=not args.no_summarize,
            dry_run=args.dry_run,
            world=config.world_id or root.name,
            llm=config.llm,
        )
    elif args.command == "knowledge":
        value = engine.router.archive.search(args.query) if args.knowledge_command == "search" else engine.router.archive.create(args.path, args.content)
    elif args.command == "map":
        if args.map_command == "search":
            value = engine.router.atlas.search(args.query)
        else:
            atlas = engine.ensure_atlas(); html = Path(atlas["html"]); __import__("webbrowser").open(html.resolve().as_uri()); value = {**atlas, "opened": True}
    elif args.command == "memory":
        if args.memory_command == "add":
            value = engine.remember(args.content, args.sector, args.source)
        else:
            engine.router.ensure_memory_scope(); value = [r.__dict__ for r in engine.router.memories.search(args.query, world=engine.router.world_id, sector=args.sector)]
    elif args.command in {"activity", "handoff", "handoffs", "runs", "activity-status"}:
        from .activity import ActivityLedger
        config = Config.load(root=root); ledger = ActivityLedger(config.memory_path); project_id = config.world_id or root.name
        if args.command == "activity-status": value = ledger.status(project_id=project_id)
        elif args.command == "handoff": value = ledger.handoff(project_id=project_id, run_id=args.run_id, action_limit=args.actions, item_limit=args.items)
        elif args.command == "handoffs":
            if args.handoffs_command == "create":
                value = ledger.create_handoff(project_id=project_id, run_id=args.run_id, title=args.title, note=args.note)
            elif args.handoffs_command == "list":
                value = ledger.handoffs(project_id=project_id, status=args.status, limit=args.limit)
            elif args.handoffs_command == "claim":
                value = ledger.claim_handoff(args.handoff_id, project_id=project_id, agent=args.agent)
            else:
                outcome = "completed" if args.handoffs_command == "complete" else "abandoned"
                value = ledger.close_handoff(args.handoff_id, project_id=project_id, outcome=outcome, agent=args.agent, reason=args.reason)
        elif args.command == "activity":
            if args.activity_command == "status": value = ledger.status(project_id=project_id)
            elif args.activity_command == "runs": value = ledger.runs(project_id=project_id, limit=args.limit)
            elif args.activity_command == "show": value = {"run_id": args.run_id, "actions": ledger.actions(args.run_id, limit=args.limit)}
            else: value = ledger.affected(args.query, project_id=project_id, limit=args.limit)
        elif args.runs_command == "list": value = ledger.runs(project_id=project_id, limit=args.limit)
        else: value = {"run_id": args.run_id, "actions": ledger.actions(args.run_id, limit=args.limit)}
    else: raise AssertionError(args.command)

    if args.json:
        output = json.dumps(value, indent=2, ensure_ascii=False, default=str)
    elif args.command == "setup": output = _format_setup(value)
    elif args.command in {"init", "connect"}: output = _format_connect(value)
    elif args.command in {"status", "doctor"}: output = _format_status(value)
    else: output = value if isinstance(value, str) else json.dumps(value, indent=2, ensure_ascii=False, default=str)
    print(output)
    return 0


if __name__ == "__main__": raise SystemExit(main())
