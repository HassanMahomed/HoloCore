# HoloCore Board for Obsidian

The original flow board shipped with HoloCore v1.1.0. This development build adds a live 3D activity globe in plugin 0.4.1.

Open **HoloCore Board → Open 3D map** in the Obsidian command palette. Choose **3D map** or **Flow board** in the toolbar. The plugin remembers your choice. Both views use the same local HoloCore activity stream.

![HoloCore star map with three fictional projects and their sessions, memories and files](assets/obsidian-star-map.png)

## Follow activity

**Live** is on by default. The time beside Live shows when the current snapshot was generated. Choose a project and a period of **Last 24 hours**, **Last 7 days**, **Last 30 days** or **All time**. The period selects sessions by their last update. Counts include earlier actions within those sessions.

Turn **Live** off to hold the current view. **Refresh** requests a new snapshot. Turning Live back on catches up to the latest recorded state. Search, camera, local filters and selection are preserved during live updates while the selected item is still present. Hiding or closing the view stops its watcher. Reopening a visible live board starts it again.

If you see **Live unavailable**, the plugin has fallen back to a single snapshot. Check the configured program in the plugin settings, install a build that supports `board --watch` and choose **Refresh** to reconnect. Only activity recorded by HoloCore appears. Check `holocore connections` if a client is missing.

## Explore the 3D map

Gold suns are projects, cyan stars are AI sessions, violet stars are memories, and mint stars are files. The outer stars trace a sphere. Files touched by several sessions appear as larger, brighter junctions. Select a shared file to see which sessions used it.

- **Flow on** repeats curved light trails along recorded links, even when the board is idle. Follow a trail from a project to a session and on to a memory or file. The repetition and speed are illustrative.
- **New activity** sends a brighter gold signal. Both ends of the link glow together as the signal crosses, then a ring expands at the destination. Coral highlights failures. A snapshot can group multiple actions. When both parts of a route change together, the animation reaches the session before continuing to the affected item.
- Choose **Flow off** with **Live** enabled to see only new changes. Turn off **Live** and leave **Flow** on to explore a fixed snapshot.
- **Mesh on** draws small, open contours around files. Clusters have faint clouds of dust that move as you orbit. Twisting strands follow recorded links. Longer, prominent routes can form wormholes with two flared openings and a narrow waist. On large maps, the most connected and active routes get priority for detail. Turn the mesh off to isolate the trails. Dust and contours are decorative.
- **Names** shows detailed labels. The default overview keeps project names visible and reveals other names when you zoom in, filter or focus. The list remains available when labels overlap.
- Select a visible item to follow it into the center. The streaks follow the zoom speed and direction. Moving between items at the same zoom gives a smooth pan. **All activity** returns to your previous overview. Choose **Pause motion** for instant navigation.

- Drag to orbit, Shift-drag to pan, and scroll to zoom. With the canvas focused, use the arrow keys and + or −. **Reset view** or Home restores the camera.
- Select a star, label, or list entry to center it and see its direct connections. Follow a session to see its files and memories. Choose **All activity** or press Escape on the map to return.
- Search across the loaded snapshot by name, path, memory text, or agent. Choose a category to narrow the list and highlight matches. Select it again to clear the filter. Hover for details when labels overlap.
- Choose **Reads**, **Edits** or **Failures** to filter the map. Select a file to see the breakdown per session, or a session to see the breakdown per file. Dashed lines indicate reads without an edit, thick lines indicate edits and coral marks failures. One file can appear under multiple filters.
- **Copy context** copies the selected item and its direct connections to your clipboard. Check for private paths and memory excerpts before pasting into another app.
- **Pause motion** stops animation while Live continues receiving data. **Play motion** resumes it. The initial setting follows your system's reduced-motion preference.

The activity filters require a HoloCore build with file event counts. With an older engine the plugin shows total touches. Counts describe hook records, so two hooks can describe the same operation. They include direct subagent activity under the parent session. Only recognized completion events count as reads or edits. Failed events are counted separately. Other events include pre-tool hooks and unknown tools. An edit event alone cannot establish that the file still differs from its last commit.

The map shows up to 40 recent main sessions in the selected period, up to eight file items per session, and the memory excerpts below (up to 280 characters each). Use the project selector to load an individual project even if its sessions fell outside the latest 40. The counts describe this snapshot.

| Column | What a card is | Where it comes from |
|---|---|---|
| Projects | A registered HoloCore project | The project registry in the HoloCore Home |
| AI sessions | One main AI client session (subagents are counted on the card) | The activity ledger (`agent_runs`) recorded by HoloCore's capture hooks |
| Memories | Up to four memories per session, plus up to three recent memories per project | Memories database shards whose provenance points at that session's transcript |
| Files touched | Files the session's tool calls touched | Activity ledger actions and their affected items |

The flow board and the main links in the star map use four recorded relationships.

- **project → session:** the session ran in that project.
- **session → memory:** the memory was distilled from that session's transcript.
- **project → memory:** a recent project memory that did not come from a session shown on the board.
- **session → file:** a recorded tool action involved the file. This can include reads as well as edits.

Click a card to highlight everything it came from and everything that came from it. Use **Open** on a file card to open the file: files inside the vault open in Obsidian, and other files open in their default app.

The filters are project, period (24 hours, 7 days, 30 days, or all time) and **Hide noise**, which hides short or mechanical memory fragments. Sessions from folders that are not registered HoloCore projects (such as an AI client's own working folders) are left out, and the footer shows how many were hidden.

## How it reads data

The plugin runs `holocore board` and draws the JSON that command prints. It never opens the Memories database itself, and the command opens the database read-only. The plugin is desktop-only because it runs a local program.

```bash
holocore board --days 7 --limit 30
holocore board --watch --days 1 --limit 40
```

The first command returns one JSON object. The second writes a full UTF-8 JSON snapshot on its own line at startup and whenever visible content changes. Press Ctrl+C to stop it. The local watcher checks SQLite's change counter and the project registry about once per second. It also rechecks rolling periods once a minute. Multiple writes can arrive together in one update. No network listener, scheduled task or permanent service is required.

## Install and remove

HoloCore Setup lists the vaults Obsidian has opened on this computer, from Obsidian's own vault list. Each vault has a tick box, and all of them start unticked. A ticked vault gets the plugin in `.obsidian/plugins/holocore-board` and the plugin is turned on for that vault. Obsidian's restricted mode must be off for community plugins to load.

From the command line:

```bash
holocore obsidian-plugin vaults
```

```bash
holocore obsidian-plugin install --vault "C:\path\to\vault"
```

```bash
holocore obsidian-plugin uninstall --vault "C:\path\to\vault"
```

Installing again updates the plugin files and the HoloCore program path, and keeps the board settings chosen in Obsidian. Uninstalling HoloCore removes the plugin from every vault Obsidian lists where it is installed. Notes in the vault are never changed.

After installing, restart Obsidian or reload the vault, then click the HoloCore Board icon in the left ribbon or run **HoloCore Board: Open board** from the command palette.
