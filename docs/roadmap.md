# HoloCore roadmap

| Version | Focus | Status |
|---|---|---|
| v0.16 | Better semantic Code Map and community knowledge generation | Implemented |
| v0.17 | Complete memory UI and research/architecture workflows | Implemented |
| v0.18 | Recoverable setup, migrations, and native Windows lifecycle | Implemented |
| v0.19 | Plain-language migration and release supply-chain hardening | Implemented |
| v1.0 | Stable contracts, verified artifacts, and complete acceptance coverage | Released |
| v1.0.1 | Native Windows uninstall experience | Released |
| v1.1 | Local Control Centre, operational visibility, and durable storage/recovery foundations | Released |
| v1.2 | Performance and efficiency first, then conversation cleanup, memory review, and context packs | Planned |
| v1.3 | Review agent work and pilot a central team Knowledge library alongside local project context | Planned |
| v1.4 | Windows MSI packaging and managed-install lifecycle | Future consideration |

## v1.0 and v1.0.1 release status

The v1.0 release-candidate verification is complete and v1.0.0 is stable and released. The candidate-only promotion instructions below are historical; they are not outstanding release gates. v1.0.1 is also released and adds the native Windows uninstall experience described in [v1.0.1](v1.0.1.md).

## v1.1 — Control Centre and reliability foundation (released as v1.1.0)

v1.1.0 brings setup, project and knowledge browsing, connection visibility, backup and restore into a local desktop Control Centre, backed by a shared local Python service boundary and stronger SQLite behavior. It also ships the HoloCore Board Obsidian plugin. No network API is implied. See [v1.1.0 release notes](v1.1.0.md) and [v1.1 implementation record](v1.1.md).

Planned outcomes:

- **Shipped in v1.1.0:** Control Centre for projects, Knowledge, Memories, Code Map, AI connections, storage status, and backup/restore; connection test and capture timestamps; scheduled backups and portable exports; SQLite reliability improvements; unified Setup and Control Centre; Obsidian Board plugin.
- **Planned for v1.2:** conversation search and deletion with an impact preview; review of proposed, duplicate, conflicting, or stale memories; task context packs; incremental processing and pause/resume; measured performance and retrieval-quality dashboard; further scale and recovery coverage.

## v1.2 — Performance first, memory and context workflows

The first v1.2 milestone is measurable performance improvement. Establish baselines, remove repeated work, make background processing controllable, and expose timings and freshness. Memory and context workflows follow, using the faster processing foundation.

### Priority 1 — Performance and efficiency

- Measure cold and warm startup, capture and indexing duration, retrieval latency, database growth, and resource use on small, medium, and large Homes. Report percentiles and test data shape rather than a single average.
- Process only new or changed transcripts and project inputs. Reuse cached results when input hashes and processing versions still match; invalidate only affected results when either changes.
- Add busy-aware scheduling and safe pause/resume checkpoints so heavy processing can yield and continue without duplicate or missing results.
- Profile SQLite read and write paths at scale. Tune indexes and bounded batches, exercise WAL contention and recovery, and document supported data sizes.
- Add a performance and quality view for measured retrieval time, context size, data freshness, and evidence relevance. Show source timestamps and mark unavailable measurements clearly.

### Priority 2 — Conversation cleanup and memory review

- Search captured conversations by project, client, and date. Preview linked Memories and Knowledge before deleting a transcript, then let users choose which derived items to remove.
- Review proposed knowledge for duplicates, conflicting decisions, and stale details with source provenance before accepting changes.

### Priority 3 — Task-specific context packs

- Provide compact, source-labelled packs for fixing a bug, continuing previous work, and explaining a feature or code area.

#### Faster recall with the right evidence

- Build on the [development search benchmark](../benchmarks/retrieval-after-search-rebuild-2026-11-15.txt). Exact names and identifiers are a good fit for full-text search. For questions expressed in different words, evaluate the existing hybrid ranking with a real optional local embedding model. Compare relevance, latency, indexing cost, and memory use before choosing defaults.
- Resolve the active project and task first. Return a short answer pack within a context budget. For each claim, include the source location, revision, applicable scope, and why it matches. Let the agent expand an individual source on demand. If evidence is weak, report the gap. If two current sources disagree, surface both.
- Capture the reason for a decision once, alongside its scope, source, and any decision it replaces. Preserve history for “why did we change this?” while using the current decision for “what should I do now?” Reuse a pack only while its scope, permissions, and underlying revisions still match.
- Extend the evaluation set with paraphrases, exact identifiers, superseded decisions, unrelated projects, and questions without an answer. Compare correct evidence in the first three results, incorrect answers on unanswerable questions, p95 latency, and context size on the same workload.

The [HoloCore Board](obsidian-board.md) Obsidian plugin, a read-only flow board of projects, AI sessions, memories, and changed files, shipped in v1.1.0 and is installed per vault by Setup. The 0.4.1 plugin preview adds a 3D network shaped by file and memory nodes with animated links and live activity, file event filters and a local snapshot stream. The development build also exposes compact context briefs through the CLI and MCP. Full memory review and conflict handling remain planned.

## v1.3 — Review agent work and share verified Knowledge

**First milestone — review work since the last visit.** In one project, group agent actions by affected file, distinguish reads from edits, and link available Git diffs. Show which revision a check covered, where attribution is uncertain, and what changed after a check passed. Let a user mark work reviewed or create a focused follow-up through the existing claimable handoff. Start with Claude Code and Codex.

**Second milestone — pilot a central team library.** Multiple users connect their own HoloCore Homes to a library hosted by their team. Each user selects which library collection applies to a project. Existing Home-level Shared notes stay within that Home. Local files, conversations, personal Memories, Agent Activity, and credentials stay local by default.

1. A contributor selects a reusable decision or procedure, previews the exact text and source references others would see, and submits it for review. A reviewer publishes a version with an owner, scope, and review date. Use team-readable references and omit private paths. Preserve revision history and flag concurrent edits for review.
2. A user signs in to the team service. The service enforces collection membership and reader, contributor, and reviewer permissions before search, excerpt retrieval, or publication. For the pilot, query published team notes online using project-selected collections and approved search terms. Keep raw prompts and local context packs on the user's machine.
3. Assemble the final pack locally. Label each result as project, personal, or team and include its source revision. A documented project exception applies only in its stated scope. Surface unresolved disagreements to the user. Offline, return local context and indicate that team Knowledge was unavailable.

**Pilot acceptance.** Two users on separate machines can retrieve the same approved decision and each see their own project details. A third user outside the collection receives no title, snippet, or result count from it. After access is revoked, new requests and reused packs exclude the team content. A revised or withdrawn decision stops appearing as current. Taking the service offline still lets both users work from their local Homes.

Selected-page Notion sync is deferred for consideration after the team-library pilot.

## v1.4 — Windows installer packaging (future consideration)

Evaluate an MSI package with reliable upgrade, repair, rollback, and uninstall behavior. PowerShell remains the primary Windows installation path and the standalone Setup EXE remains the secondary option. MSI packaging does not itself establish a trusted publisher or remove SmartScreen warnings for unsigned direct downloads; signing and distribution remain separate decisions.

## Roadmap status and scope

“In progress” identifies the active release line, not a claim that every listed feature is implemented or accepted. Features described as planned are targets for that phase and become available only when implemented, documented, and verified against their acceptance criteria. Version assignments may be refined as implementation and scale evidence become available.
