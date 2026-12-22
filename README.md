# HoloCore Context Engine

[![License: GPL v3](https://img.shields.io/badge/License-GPL_v3-blue.svg)](LICENSE)

![HoloCore Context Engine icon](docs/assets/holocore-icon.png)

**HoloCore Context Engine** is a local AI knowledge and activity system for all your projects. Version `1.1.0` adds a desktop Control Centre, Home backups and restore, the Obsidian Board, stronger SQLite reliability, and keeps PowerShell installation as the primary Windows path.

![HoloCore copper-and-ink infographic comparing broad project context with its focused Code Map, Knowledge, and Memories retrieval route](docs/assets/holocore-context-engine-token-savings.png)

![HoloCore Home and project storage model](docs/assets/holocore-home-world-structure.svg)

The runtime is HoloCore-native. It does not import, launch, or require the original Obsidian Second Brain, Graphify, or MemPalace applications. Those projects were behavioral references for the rewrite and are not runtime components.

## What's new in v1.1.0

The desktop Control Centre brings project and knowledge browsing, AI connection health,
Memories, Code Map, and backup and restore into one app. v1.1.0 also ships the HoloCore
Board for Obsidian and stronger SQLite reliability. Read the [release notes](docs/v1.1.0.md)
or [download v1.1.0](https://github.com/HassanMahomed/HoloCore/releases/tag/v1.1.0).

## What's next: performance first

The next roadmap phase prioritizes faster incremental processing, safe pause/resume,
measured retrieval and storage performance, then conversation cleanup, memory review,
and task-specific context packs. See the [v1.2 roadmap](docs/roadmap.md#v12-performance-first-memory-and-context-workflows).

From a source checkout, run `holocore desktop` to open the native control centre.
The Setup application also offers **Open control centre**.

## In simple terms

HoloCore gives an AI assistant three kinds of context, using plain names in the user interface:

- **Knowledge:** verified notes, rules, and decisions.
- **Code Map:** files, functions, dependencies, and relationships.
- **Memories:** useful details from previous work, conversations, errors, and decisions.

You choose one **HoloCore Home**. `Knowledge` is one Obsidian-ready vault shared by every registered project. Old installs can migrate in place; legacy folder names remain available as junctions for older HoloCore versions and existing links.

```text
<Home>/
├── Knowledge/                     One Obsidian vault
│   ├── Projects/<project-id>/     Durable knowledge for one project
│   ├── Shared/                    Knowledge intentionally shared by projects
│   └── system/index.md            Vault entry point
├── Projects/<project-id>/CodeMap/  Project code map
├── Memories/                       Memory database and chat history
│   ├── animus.db                   Kept for database compatibility
│   └── ChatHistory/<project-id>/   Original chat audits
├── Connections/                    AI client setup
└── worlds.json                     Kept for registry compatibility
```

Knowledge is shared as a vault, but retrieval remains scoped: HoloCore searches the active project's entries and `Shared`, not every other project's entries.

For an existing installation, preview the one-time rename with `holocore migrate-layout`, then apply it with `holocore migrate-layout --apply`. HoloCore updates do not rename personal folders automatically. The migration keeps `worlds.json` and `animus.db` in their existing roles and creates legacy folder junctions when Windows supports them.

Open the vault with `holocore open-knowledge` (`holocore open-archive` remains supported).

## How retrieval works

HoloCore builds one route and executes it once:

`readiness check → Code Map → project Knowledge + Shared → Memories when history matters → exact sources`

`holocore search` checks the Code Map freshness and refreshes it when required. The map narrows the project scope first. Knowledge adds verified notes. Memories are searched only for questions about earlier work, errors, attempts, or conversations. Every selected source runs at most once, and a recursion guard prevents a HoloCore search from routing back into itself.

## Benchmark results

On the HoloCore repository, the corrected relevance-gated route returned fewer estimated retrieval tokens than Graphify-only:

| Retrieval mode | Estimated tokens/query |
|---|---:|
| Naive full corpus | ~133,866 |
| Graphify-only | ~242 |
| HoloCore | ~156 |

HoloCore used approximately 35.5% fewer retrieval tokens than the structural-map-only baseline across five code questions. Code queries used `check → Code Map`; architecture and prior-work queries used bounded `check → Code Map → Knowledge → Memories` routes. Full timings and reproduction details are in the [plain-text benchmark results](benchmarks/holocore-vs-graphify-2026-07-16.txt).

To view every registered project's structural graph in Obsidian, run `holocore obsidian-vault`, then open the generated `HoloCore Obsidian Vault` folder inside HoloCore Home as the Obsidian vault.

The shared Obsidian view can refresh automatically. `holocore watch --install --home "C:\\Brains\\Holocore Home"` installs a Windows logon trigger; it polls registered projects every 30 seconds, reconciles changed projects, and regenerates `HoloCore Obsidian Vault`. The watcher reads project sources and Code Map inputs only, so its generated Markdown cannot trigger a refresh loop. `holocore watch --uninstall` removes the trigger.

## Automatic memory and agent activity

Setup installs local capture hooks for supported clients:

- Claude Code and Codex record session, prompt, tool, subagent, stop, and session-end events supported by the client.
- Cursor, Gemini CLI, and OpenCode record supported tool, file-edit, and session lifecycle events as activity only.
- Conversation content is captured at safe transcript checkpoints.
- The activity ledger records the agent, action, status, time, and affected file paths without storing tool payloads, prompts, secrets, or authorization values.

The hook reads only new transcript content, stores a raw audit under the project, distills useful memories into HoloCore's local memory store, and automatically promotes useful facts, decisions, preferences, entities, and summaries into the active project's Knowledge. Promotion uses deterministic names and deduplication so the same extraction is not repeatedly added.

Hooks are installed automatically but require client trust once:

- In Claude Code, restart the project and use `/mcp` to approve or confirm the HoloCore server.
- In Codex, restart or reopen the project and use `/hooks` to review and trust the HoloCore Stop hook.

## Windows install

**Primary method — PowerShell:** open PowerShell and run:

```powershell
irm https://github.com/HassanMahomed/HoloCore/releases/latest/download/install.ps1 | iex
```

**Alternative — standalone Setup EXE:** [download HoloCore Setup](https://github.com/HassanMahomed/HoloCore/releases/latest/download/holocore-setup-windows-x64.exe), double-click it, and follow the setup screens. The checksummed executable carries the HoloCore engine and opens the native first-run setup without Python or a terminal. After setup, it opens the Control Centre in the same app; later launches go straight to the Control Centre, where Setup remains available. It lets you choose HoloCore Home, select a first project and optional features, review detected AI clients and Ollama models, and inspect the planned paths before applying. HoloCore appears under **Windows Settings → Apps → Installed apps**. Windows may show **Unknown publisher** for this unsigned community build. Confirm that you downloaded it from this repository before choosing **More info → Run anyway**.

An MSI installer is being considered for a future release; it is not available yet. Packaging as MSI alone would not remove Windows publisher warnings for direct downloads.

![HoloCore desktop Control Centre showing projects, knowledge, Memories, and AI connections](docs/assets/holocore-control-centre.jpg)

The downloadable Windows executables, checksums, SBOM, and build-provenance records are also available on the [GitHub Releases page](https://github.com/HassanMahomed/HoloCore/releases). See the [Windows installation guide](docs/windows-installation.md) for unattended options, upgrades, and removal.

## Developer install

Install from Git:

```powershell
uv tool install "git+https://github.com/HassanMahomed/HoloCore.git"
```

Set up the first project and explicitly choose the shared Home:

```powershell
cd <project>
holocore setup --home <Home>
```

Later projects reuse the saved Home:

```powershell
cd <another-project>
holocore setup
```

On an interactive first run without `--home`, setup asks where the shared Home should live. `holocore home <Home>` selects or changes it explicitly.

After setup:

```powershell
holocore status
holocore paths
holocore worlds
holocore search "Why did we choose SQLite?"
holocore console                    # open the local browser Console
holocore connections                # installed versus connected AI clients
holocore activity affected "app.py" # agents and actions that touched an item
holocore handoff                    # bounded summary for the next agent
holocore handoffs create <run-id> --title "Continue release work"
holocore handoffs list --status open
```

### Development preview

The [Obsidian Board](docs/obsidian-board.md) shows project activity in a 3D network shaped by file and memory nodes. **Flow** animates recorded connections between projects, sessions, memories and files. **Live** highlights incoming changes in gold and failures in coral. Switch off Flow to see only new activity. Choose a time period, filter reads, edits or failures, and select a star to inspect or copy its connections. For a local stream of JSON snapshots, run `holocore board --watch --days 7`.

![HoloCore Board 3D star map with sample activity](docs/assets/obsidian-star-map.png)

Run `holocore context "Why did we choose SQLite?" --max-chars 1600` in a project, or call the MCP tool `holocore_context` with `root`, `query` and optional `max_chars`. The brief uses one routed search. It interleaves Knowledge, Memories and Code Map matches, removes repeated excerpts and includes source references. The character budget covers the evidence and citations. Warnings and counts are reported separately. The default is 1,600 characters and the allowed range is 256 to 12,000.

Check `status` for `no_evidence` or `budget_too_small`. Inspect original sources before acting on a decision. This preview does not resolve contradictions or determine which decision supersedes another.

### Local Console

The Console brings chat history, memories, verified knowledge, the code map,
agent activity, affected items, storage locations, and commands into one local
view. Knowledge edits are validated; captured conversations remain immutable.

Use the Project selector in the Console header to move between registered
projects without restarting the server. The Commands tab is grouped by
purpose; the other sections are scoped to the selected project.

Console sections:

- **Chat History** — captured provider transcripts, dates, sources, and searchable text.
- **Memories** — saved details from earlier work and conversations.
- **Knowledge** — editable Markdown notes with managed/user-owned provenance and source links.
- **Code Map** — project items, relationships, paths, explanations, and clusters.
- **Agent Activity** — filter agents by action, status, tool, or affected item; see handoff totals at a glance.
- **Locations** — exact Home, project, memory, knowledge, code-map, raw-chat, and connection paths.
- **Commands** — available actions grouped by purpose for Claude, Codex, and MCP clients.
- **Setup & Updates** — connections, diagnostics, cleanup preview, migration, and freshness status.

The older technical names remain accepted by the CLI and MCP API for backward compatibility, but new user-facing documentation prefers project, knowledge, code map, activity, memory, item, and cluster.

Open `<Home>/Knowledge` as one Obsidian vault if you want Obsidian's Markdown and graph interface. Obsidian is optional; HoloCore works from the CLI and AI clients without it.

## Keep every project current

```powershell
holocore sync-all
holocore update
```

`sync-all` reconciles generated integration files and refreshes the Code Map for every registered project. `update` upgrades the installed CLI and then performs the same all-project reconciliation. For a large installation, update the CLI first and reconcile separately:

```powershell
holocore update --no-sync
holocore sync-all
```

The second command can take time because it reads each registered project's source files and rebuilds its Code Map. Press `Ctrl+C` to stop a refresh safely; the installed CLI remains updated. Close active Claude/Codex MCP sessions before updating if Windows reports that `holocore.exe` is in use. Missing project folders are reported without stopping other projects.

Optional automatic updates are deliberately session-driven, not scheduled:

```powershell
holocore auto-update --enable
holocore auto-update                 # show status
holocore auto-update --check-now
```

HoloCore checks GitHub at most once per day after it records real activity. Offline failures are quiet and retried later. If an update is available, it is installed only after the AI session ends. There is no resident background process and no Windows Scheduled Task.

## AI clients

Setup detects Claude Code, Codex, Gemini CLI, Cursor, and OpenCode, then asks which detected clients to connect. Setup creates non-destructive project integrations:

- Claude receives `.mcp.json`, project slash commands and skills, plus a `SessionEnd` capture hook.
- Codex receives `.codex/config.toml`, `$`-invoked skills under `.agents/skills`, plus a `Stop` capture hook.
- Gemini, Cursor, and OpenCode receive their native project MCP and command formats.

Use `holocore detect-clients` to inspect detection, `holocore connections` to distinguish installed apps from working HoloCore connections, and `holocore connect` to add or repair integrations after installing another client. `holocore update` and the Windows upgrade flow rescan automatically. Existing unrelated settings are preserved; invalid files are reported and skipped rather than overwritten.

## Legacy/internal vocabulary

Existing installations, paths, and APIs keep these mappings: **Archive = Knowledge**, **Atlas = Code Map**, **Animus = Memories**, **World = Project**, **Sector = Area**, **Memory Shard = Memory**, **Archive Entry = Knowledge Note**, **Signal = Item**, **Constellation = Cluster**, **Deck = Collection**, and **Chronicle = History**.

## Documentation

![HoloCore parity release workflow](docs/assets/workflow-parity-release.svg)

The current release includes code-map clusters, audits, relationship paths and exports; memory search, timelines, consolidation and optional embedding retrieval; conflict-aware knowledge promotion; native AI-client integration generation; and claimable agent handoffs. The interactive Code Map is portable and searchable. For a Markdown knowledge view, open `<Home>/Knowledge` in Obsidian.

- [Visual guide](docs/visual-guide.md)
- [User guide](docs/user-guide.md)
- [Installation guide](docs/installation.md)
- [One-line Windows installation](docs/windows-installation.md)
- [Agent activity ledger](docs/agent-activity.md)
- [What is new in v0.11](docs/v0.11.md)
- [Folder naming and in-place migration plan](docs/folder-layout-migration-plan.md)
- [Version 0.12 release notes](docs/v0.12.md)
- [Version 0.13 release notes](docs/v0.13.md)
- [Version 0.14 release notes](docs/v0.14.md)
- [Version 0.15 release notes](docs/v0.15.md)
- [Version 0.16 release notes](docs/v0.16.md)
- [Version 0.17 release notes](docs/v0.17.md)
- [Version 0.18 release notes](docs/v0.18.md)
- [Version 0.19 release notes](docs/v0.19.md)
- [Version 1.0 release and verification](docs/v1.0.md)
- [Release roadmap](docs/roadmap.md)
- [What is new in v0.10](docs/v0.10.md)
- [What is new in v0.9](docs/v0.9.md)
- [Prerequisites and optional graph tools](docs/prerequisites.md)
- [Workflow guide](docs/workflows.md)
- [Slash-command and skill reference](docs/slash-commands.md)
- [Configuration guide](docs/configuration.md)
- [MCP reference](docs/mcp-reference.md)
- [Architecture and technical guide](docs/architecture.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Portability and AI-client guide](docs/portability-ai-clients.md)
- [Capability status](docs/capability-status.md)
- [Product identity and discovery tags](BRANDING.md)
- [Acknowledgments and third-party provenance](THIRD_PARTY_NOTICES.md)

## Safety model

HoloCore is local-first. Knowledge Markdown, project Code Maps, Memories, transcript cursors, and raw chats stay in the user-selected Home. Setup and reconciliation merge only HoloCore-owned integration entries. Capture hooks are non-blocking and should never prevent the parent AI client from ending a session.

Raw chats and Memories can contain sensitive information. HoloCore excludes their paths from source control; protect and back them up according to your own data policy.

## License and development

HoloCore is free and open-source software licensed under the [GNU General Public License v3.0 only](LICENSE). Anyone may use, study, fork, and modify it. If you distribute HoloCore or a modified version, you must provide the corresponding source code under GPLv3 and preserve the same freedoms for recipients. Private modifications do not have to be published. Contributions and improvements are welcome. Third-party behavioral inspirations and their licenses are recorded in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Official Windows releases follow the [code signing policy](docs/code-signing-policy.md). HoloCore intends to apply for free open-source signing through SignPath Foundation; until acceptance and integration are complete, community executables are identified as unsigned and protected by release checksums and GitHub provenance.

Development verification:

```powershell
$env:PYTHONPATH = "src"
python -m pytest -q
uv build
```
