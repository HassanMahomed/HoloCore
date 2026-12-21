/* HoloCore Board for Obsidian. Plain CommonJS, no build step.
 * Reads HoloCore data only by running `holocore board`; it never opens the database itself. */
'use strict';
const { Plugin, ItemView, PluginSettingTab, Setting, Notice, addIcon } = require('obsidian');
const { execFile, spawn } = require('child_process');

const VIEW_TYPE = 'holocore-board';
const ICON = 'holocore-board';
const DEFAULTS = { command: [], days: 7, project: '', hideNoise: true, view: 'map', motion: null, live: true, flow: true, names: 'auto' };
const PERIODS = [[1, 'Last 24 hours'], [7, 'Last 7 days'], [30, 'Last 30 days'], [0, 'All time']];
const COLUMNS = [
  { key: 'projects', title: 'Projects', empty: 'No projects in this period' },
  { key: 'files', title: 'Files touched', empty: 'No file activity recorded' },
  { key: 'sessions', title: 'AI sessions', empty: 'No AI sessions recorded in this period' },
  { key: 'memories', title: 'Memories', empty: 'No memories linked to these sessions' },
];
const NAMES = { auto: 'Names: auto', all: 'Names: all', off: 'Names: off' };
// A home is a code or work project, a folder of documents, or a group of general chats.
const KINDS = {
  project: { label: 'Project', group: 'Projects', color: '#ffb45c' },
  workspace: { label: 'Document workspace', group: 'Workspaces', color: '#ff8fc7' },
  topic: { label: 'Topic', group: 'Topics', color: '#c9d4e5' },
};
const kindOf = item => KINDS[item?.kind] ? item.kind : 'project';

// Files belong to their project directly; the sessions that touched them come second.
function withProjectFiles(data) {
  const projects = new Set(data.projects.map(item => item.id));
  const owned = data.files.filter(item => projects.has('project:' + item.project))
    .map(item => ({ source: 'project:' + item.project, target: item.id, latest: item.latest }));
  return [...owned, ...data.links];
}

// Board links run left to right: project → files → sessions that touched them → memories.
function boardLinks(data) {
  const touched = new Set(data.links.filter(link => link.target.startsWith('file:')).map(link => link.source));
  return withProjectFiles(data).flatMap(link => {
    if (link.target.startsWith('file:') && !link.source.startsWith('project:')) {
      return [{ ...link, source: link.target, target: link.source }];
    }
    // A session that touched files is reached through them.
    if (link.source.startsWith('project:') && touched.has(link.target)) return [];
    return [link];
  });
}
const AGENTS = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor', gemini: 'Gemini', opencode: 'OpenCode' };

function ago(value) {
  const time = Date.parse(value || '');
  if (Number.isNaN(time)) return '';
  const minutes = Math.round((Date.now() - time) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 14) return `${days} d ago`;
  return new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function plural(count, word, many = `${word}s`) {
  return `${count} ${count === 1 ? word : many}`;
}

function fileSummary(item) {
  if (item.mapped) return 'In the Code Map · no AI session has touched it';
  if (item.reads == null) return plural(item.touches, 'recorded touch', 'recorded touches');
  return [item.edits && plural(item.edits, 'edit'), item.reads && plural(item.reads, 'read'),
    item.failed && item.failed + ' failed', item.other && item.other + ' other',
    item.subagent_touches && item.subagent_touches + ' by subagents'].filter(Boolean).join(' · ');
}

function runBoard(command, args) {
  return new Promise((resolve, reject) => {
    if (!command || !command.length) {
      reject(new Error('The HoloCore command is not set. Open Settings → HoloCore Board, or run HoloCore Setup again.'));
      return;
    }
    execFile(command[0], [...command.slice(1), 'board', ...args],
      { windowsHide: true, timeout: 120000, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && error.code === 'ENOENT') {
          reject(new Error(`HoloCore was not found at ${command[0]}. Run HoloCore Setup again, or set the program in Settings → HoloCore Board.`));
          return;
        }
        if (error) {
          reject(new Error((stderr || '').trim().split('\n').pop() || error.message));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseError) {
          reject(new Error('HoloCore returned data this plugin could not read. Update HoloCore and try again.'));
        }
      });
  });
}

class BoardView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.data = null;
    this.selected = null;
    this.cards = new Map();
    this.generation = 0;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'HoloCore board'; }
  getIcon() { return ICON; }

  async onOpen() {
    this.closed = false;
    const root = this.contentEl;
    root.empty();
    root.addClass('holocore-board');
    this.buildToolbar(root.createDiv({ cls: 'hcb-toolbar' }));
    this.scroller = root.createDiv({ cls: 'hcb-scroller' });
    this.footer = root.createDiv({ cls: 'hcb-footer' });
    this.resizer = new ResizeObserver(() => this.drawLinks());
    this.resizer.observe(this.scroller);
    const doc = root.ownerDocument;
    this.visibility = new doc.defaultView.IntersectionObserver(([entry]) => {
      this.inView = entry.isIntersecting;
      this.syncVisibility();
    });
    this.visibility.observe(root);
    this.onVisibility = () => this.syncVisibility();
    doc.addEventListener('visibilitychange', this.onVisibility);
  }

  async onClose() {
    this.closed = true;
    this.stopStream();
    this.visibility?.disconnect();
    this.contentEl.ownerDocument.removeEventListener('visibilitychange', this.onVisibility);
    this.map?.destroy();
    if (this.resizer) this.resizer.disconnect();
  }

  buildToolbar(bar) {
    const brand = bar.createDiv({ cls: 'hcb-brand' });
    brand.createDiv({ cls: 'hcb-mark' });
    const words = brand.createDiv();
    words.createDiv({ cls: 'hcb-title', text: 'HoloCore' });
    words.createDiv({ cls: 'hcb-subtitle', text: 'Project activity' });

    const settings = this.plugin.settings;
    const views = bar.createDiv({ cls: 'hcb-views' });
    this.modes = new Map();
    for (const [mode, title] of [['map', '3D map'], ['flow', 'Flow board']]) {
      const button = views.createEl('button', { text: title });
      this.modes.set(mode, button);
      button.onclick = () => this.switchMode(mode);
    }
    this.updateMode();
    this.projectSelect = bar.createEl('select', { cls: 'hcb-control', attr: { 'aria-label': 'Project' } });
    this.projectSelect.createEl('option', { text: 'All projects', value: '' });
    this.projectSelect.onchange = () => this.changeFilter({ project: this.projectSelect.value });

    const period = bar.createEl('select', { cls: 'hcb-control', attr: { 'aria-label': 'Period' } });
    for (const [days, label] of PERIODS) {
      const option = period.createEl('option', { text: label, value: String(days) });
      if (days === settings.days) option.selected = true;
    }
    period.onchange = () => this.changeFilter({ days: Number(period.value) });

    const noise = bar.createEl('label', { cls: 'hcb-toggle' });
    const box = noise.createEl('input', { type: 'checkbox' });
    box.checked = settings.hideNoise;
    noise.appendText('Hide noise');
    box.onchange = () => this.changeFilter({ hideNoise: box.checked });

    const live = bar.createEl('label', { cls: 'hcb-toggle' });
    const follow = live.createEl('input', { type: 'checkbox' });
    follow.checked = settings.live;
    live.appendText('Live');
    live.title = 'Follow recorded activity while this board is visible';
    follow.onchange = () => {
      settings.live = follow.checked;
      this.plugin.saveSettings();
      if (follow.checked || !this.data || this.scroller.hasClass('hcb-busy')) this.refresh();
      else {
        this.stopStream();
        this.scroller.toggleClass('hcb-busy', false);
        this.setStatus('Paused');
      }
    };
    const refresh = bar.createEl('button', { cls: 'hcb-button', text: 'Refresh' });
    refresh.onclick = () => this.refresh();
    this.status = bar.createDiv({ cls: 'hcb-status' });
  }

  updateMode() {
    for (const [key, button] of this.modes) {
      button.setAttribute('aria-pressed', String(this.plugin.settings.view === key));
    }
  }

  switchMode(mode) {
    this.plugin.settings.view = mode;
    this.updateMode();
    if (this.data) this.render();
    return this.plugin.saveSettings();
  }

  async changeFilter(change) {
    Object.assign(this.plugin.settings, change);
    this.selected = null;
    this.refresh(true);
    await this.plugin.saveSettings();
  }

  syncVisibility() {
    if (this.closed) return;
    if (!this.inView || this.contentEl.ownerDocument.hidden) {
      if (this.child) this.stopStream();
    }
    else if (!this.child && (this.plugin.settings.live || !this.data)) this.refresh();
  }

  stopStream() {
    this.generation++;
    if (!this.child) return;
    this.child.stdin.end();
    this.child = null;
  }

  setStatus(label) {
    this.status.setText(label);
    this.map?.setStatus(label);
  }

  async refresh(reset = false) {
    this.stopStream();
    if (this.closed) return;
    const generation = this.generation;
    const settings = this.plugin.settings;
    this.setStatus('Reading HoloCore…');
    this.scroller.toggleClass('hcb-busy', true);
    const args = ['--days', String(settings.days || 0), '--limit', '40'];
    if (settings.project) args.push('--project', settings.project);
    if (!settings.hideNoise) args.push('--show-noise');
    const accept = (snapshot, label) => {
      if (generation !== this.generation) return;
      const previous = !reset && this.data;
      reset = false;
      this.data = snapshot;
      this.render(previous);
      this.scroller.toggleClass('hcb-busy', false);
      const time = new Date(snapshot.generated_at).toLocaleTimeString();
      this.setStatus(label + ' · ' + time);
    };
    const snapshot = async label => {
      try {
        const data = await runBoard(settings.command, args);
        accept(data, label);
      } catch (error) {
        if (generation !== this.generation) return;
        this.data = null;
        this.map?.destroy();
        this.map = null;
        this.renderError(error);
        this.scroller.toggleClass('hcb-busy', false);
        this.setStatus('Could not read HoloCore');
      }
    };
    if (!settings.live || !settings.command?.length) return snapshot('Snapshot');
    if (!this.inView || this.contentEl.ownerDocument.hidden) return;
    const child = this.child = spawn(settings.command[0],
      [...settings.command.slice(1), 'board', ...args, '--watch', '--stop-on-eof'], { windowsHide: true });
    let buffer = '';
    const failed = () => {
      if (this.child !== child) return;
      this.child = null;
      child.stdin.end();
      snapshot('Live unavailable · Snapshot');
    };
    child.on('error', failed);
    child.once('close', failed);
    child.stdin.on('error', failed);
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (this.child !== child) return;
      buffer += chunk;
      if (buffer.length > 64 * 1024 * 1024) return failed();
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let data;
        try { data = JSON.parse(line); } catch { return failed(); }
        if (data?.format !== 'holocore-board') return failed();
        accept(data, 'Live');
      }
    });
  }

  renderError(error) {
    this.scroller.empty();
    this.footer.empty();
    const box = this.scroller.createDiv({ cls: 'hcb-message' });
    box.createEl('h3', { text: 'HoloCore could not be reached' });
    box.createEl('p', { text: error.message });
    box.createEl('p', { cls: 'hcb-muted', text: `Command: ${(this.plugin.settings.command || []).join(' ') || 'not set'}` });
  }

  render(previous) {
    const data = this.data;
    const select = this.projectSelect;
    select.empty();
    select.createEl('option', { text: 'All projects', value: '' });
    const groups = new Map();
    for (const choice of data.project_choices || []) {
      const kind = kindOf(choice);
      if (!groups.has(kind)) groups.set(kind, select.createEl('optgroup', { attr: { label: KINDS[kind].group } }));
      const option = groups.get(kind).createEl('option', { text: choice.name, value: choice.id });
      if (choice.id === this.plugin.settings.project) option.selected = true;
    }

    this.links = boardLinks(data);
    this.footer.empty();
    const hidden = data.unregistered_sessions || 0;
    if (!data.database_found) this.footer.setText('No HoloCore memories database was found in this Home yet.');
    else if (hidden) this.footer.setText(`${plural(hidden, 'session')} from folders that are not registered HoloCore projects are hidden.`);
    this.footer.toggleClass('is-empty', !this.footer.getText());
    if (this.plugin.settings.view === 'map' && previous && this.map) {
      this.map.update(data, previous);
      return;
    }
    this.map?.destroy();
    this.map = null;
    this.board = this.svg = this.paths = null;
    const top = this.scroller.scrollTop, left = this.scroller.scrollLeft;
    this.scroller.empty();
    this.cards.clear();
    if (this.plugin.settings.view === 'map') {
      this.map = new ActivityMap(this.scroller, data, {
        open: path => this.openFile(path),
        openProject: id => this.changeFilter({ project: id }),
        current: this.plugin.settings.project,
        motion: this.plugin.settings.motion,
        flow: this.plugin.settings.flow,
        names: this.plugin.settings.names,
        setNames: names => {
          this.plugin.settings.names = names;
          this.plugin.saveSettings();
        },
        setFlow: enabled => {
          this.plugin.settings.flow = enabled;
          this.plugin.saveSettings();
        },
        setMotion: enabled => {
          this.plugin.settings.motion = enabled;
          this.plugin.saveSettings();
        },
        select: id => { this.selected = id; },
      });
      this.map.focus(this.selected);
      this.map.setStatus(this.status.getText());
      return;
    }
    this.board = this.scroller.createDiv({ cls: 'hcb-board' });
    this.svg = this.board.createSvg('svg', { cls: 'hcb-links' });
    const defs = this.svg.createSvg('defs');
    // User-space units: a bounding-box gradient would make perfectly horizontal lines invisible.
    this.gradient = defs.createSvg('linearGradient', { attr: { id: 'hcb-copper', gradientUnits: 'userSpaceOnUse', x1: '0', y1: '0', y2: '0' } });
    const gradient = this.gradient;
    gradient.createSvg('stop', { attr: { offset: '0%', 'stop-color': '#C0521F' } });
    gradient.createSvg('stop', { attr: { offset: '100%', 'stop-color': '#F3B33D' } });
    this.board.onclick = (event) => { if (event.target === this.board || event.target === this.svg) this.select(null); };

    const ordered = this.order(data, this.links);
    COLUMNS.forEach((column) => {
      const items = ordered[column.key];
      const element = this.board.createDiv({ cls: `hcb-column hcb-column-${column.key}` });
      const head = element.createDiv({ cls: 'hcb-column-head' });
      head.createSpan({ text: column.title });
      head.createSpan({ cls: 'hcb-count', text: String(items.length) });
      if (!items.length) element.createDiv({ cls: 'hcb-empty', text: column.empty });
      for (const item of items) this.cards.set(item.id, this[`${column.key}Card`](element, item));
    });

    if (previous) this.scroller.scrollTo(left, top);
    window.requestAnimationFrame(() => { this.drawLinks(); this.applySelection(); });
  }

  /* Order cards so lines run mostly straight: each card follows its earliest card in the column before. */
  order(data, links) {
    const rank = new Map();
    const ordered = {};
    for (const { key } of COLUMNS) {
      const from = new Map();
      for (const link of links) {
        const source = rank.get(link.source);
        if (source != null && source < (from.get(link.target) ?? 1e9)) from.set(link.target, source);
      }
      // The sort is stable, so ties keep HoloCore's order (busiest files, newest sessions).
      ordered[key] = [...data[key]].sort((a, b) => (from.get(a.id) ?? 1e9) - (from.get(b.id) ?? 1e9));
      const base = rank.size;
      ordered[key].forEach((item, index) => rank.set(item.id, base + index));
    }
    return ordered;
  }

  card(column, item, cls) {
    const card = column.createDiv({ cls: `hcb-card ${cls}` });
    card.dataset.id = item.id;
    card.tabIndex = 0;
    card.onclick = (event) => { event.stopPropagation(); this.select(this.selected === item.id ? null : item.id); };
    card.onkeydown = (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); card.click(); } };
    return card;
  }

  projectsCard(column, item) {
    const kind = kindOf(item);
    const card = this.card(column, item, `hcb-project is-${kind}`);
    const top = card.createDiv({ cls: 'hcb-row' });
    top.createSpan({ cls: 'hcb-card-title', text: item.name });
    if (this.plugin.settings.project !== item.project) {
      const open = top.createEl('button', { cls: 'hcb-open', text: 'Open', attr: { 'aria-label': `Open ${item.name}` } });
      open.onclick = (event) => { event.stopPropagation(); this.changeFilter({ project: item.project }); };
    }
    if (kind !== 'project') card.createSpan({ cls: 'hcb-kind', text: KINDS[kind].label });
    card.createDiv({ cls: 'hcb-meta', text: `${plural(item.sessions, 'session')} here · ${item.all_sessions} recorded in total` });
    if (item.root) {
      const path = card.createDiv({ cls: 'hcb-path', text: item.root });
      path.title = item.root;
    }
    return card;
  }

  sessionsCard(column, item) {
    const card = this.card(column, item, `hcb-session is-${item.status}`);
    const top = card.createDiv({ cls: 'hcb-row' });
    top.createSpan({ cls: 'hcb-agent', text: AGENTS[item.agent] || item.agent });
    top.createSpan({ cls: `hcb-pill is-${item.status}`, text: item.status === 'completed' ? 'done' : item.status });
    top.createSpan({ cls: 'hcb-time', text: ago(item.updated_at) });
    const title = card.createDiv({ cls: 'hcb-card-text', text: item.title || 'No conversation text recorded' });
    if (!item.title) title.addClass('hcb-muted');
    title.title = item.title || '';
    const facts = [plural(item.actions, 'action')];
    facts.push(item.memories == null ? 'no transcript linked' : plural(item.memories, 'memory', 'memories'));
    if (item.subagents) facts.push(plural(item.subagents, 'subagent'));
    card.createDiv({ cls: 'hcb-meta', text: facts.join(' · ') });
    return card;
  }

  memoriesCard(column, item) {
    const card = this.card(column, item, 'hcb-memory');
    const top = card.createDiv({ cls: 'hcb-row' });
    top.createSpan({ cls: 'hcb-kind', text: item.kind });
    top.createSpan({ cls: 'hcb-time', text: ago(item.created_at) });
    const text = card.createDiv({ cls: 'hcb-card-text hcb-clamp-4', text: item.text });
    text.title = item.text;
    if (!item.session) card.createDiv({ cls: 'hcb-meta', text: 'From this project, not a session shown here' });
    return card;
  }

  filesCard(column, item) {
    const card = this.card(column, item, item.mapped ? 'hcb-file is-untouched' : 'hcb-file');
    const top = card.createDiv({ cls: 'hcb-row' });
    top.createSpan({ cls: 'hcb-card-title', text: item.label });
    const open = top.createEl('button', { cls: 'hcb-open', text: 'Open', attr: { 'aria-label': `Open ${item.label}` } });
    open.onclick = (event) => { event.stopPropagation(); this.openFile(item.path); };
    const path = card.createDiv({ cls: 'hcb-path', text: item.path });
    path.title = item.path;
    card.createDiv({ cls: 'hcb-meta', text: fileSummary(item) });
    return card;
  }

  async openFile(path) {
    const adapter = this.app.vault.adapter;
    const base = typeof adapter.getBasePath === 'function' ? adapter.getBasePath() : '';
    const normal = (value) => value.replace(/\\/g, '/').toLowerCase();
    if (base && normal(path).startsWith(normal(base) + '/')) {
      await this.app.workspace.openLinkText(path.slice(base.length + 1).replace(/\\/g, '/'), '', true);
      return;
    }
    try {
      const failure = await (window.require || require)('electron').shell.openPath(path);
      if (failure) new Notice(`Could not open ${path}: ${failure}`);
    } catch (error) {
      new Notice(`Could not open ${path}`);
    }
  }

  drawLinks() {
    if (!this.board || !this.svg || !this.links) return;
    const width = this.board.scrollWidth;
    const height = this.board.scrollHeight;
    this.svg.setAttr('width', String(width));
    this.svg.setAttr('height', String(height));
    this.svg.setAttr('viewBox', `0 0 ${width} ${height}`);
    this.gradient.setAttr('x2', String(width));
    this.svg.querySelectorAll('path').forEach((path) => path.remove());
    const origin = this.board.getBoundingClientRect();
    this.paths = [];
    for (const link of this.links) {
      const from = this.cards.get(link.source);
      const to = this.cards.get(link.target);
      if (!from || !to) continue;
      const a = from.getBoundingClientRect();
      const b = to.getBoundingClientRect();
      const x1 = a.right - origin.left;
      const y1 = a.top + a.height / 2 - origin.top;
      const x2 = b.left - origin.left;
      const y2 = b.top + b.height / 2 - origin.top;
      const bend = Math.max(40, (x2 - x1) * 0.5);
      const path = this.svg.createSvg('path', {
        cls: 'hcb-link',
        attr: { d: `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}` },
      });
      path.dataset.source = link.source;
      path.dataset.target = link.target;
      this.paths.push(path);
    }
    this.applySelection();
  }

  select(id) {
    this.selected = id;
    this.applySelection();
  }

  /* The selected card's whole chain: everything it came from and everything that came from it. */
  chain(id) {
    const keep = new Set([id]);
    const walk = (start, forward) => {
      const queue = [start];
      while (queue.length) {
        const current = queue.shift();
        for (const link of this.links) {
          const [from, to] = forward ? [link.source, link.target] : [link.target, link.source];
          if (from === current && !keep.has(to)) { keep.add(to); queue.push(to); }
        }
      }
    };
    walk(id, true);
    walk(id, false);
    return keep;
  }

  applySelection() {
    if (!this.board) return;
    const keep = this.selected ? this.chain(this.selected) : null;
    this.board.toggleClass('has-selection', Boolean(keep));
    for (const [id, card] of this.cards) {
      card.toggleClass('is-selected', id === this.selected);
      card.toggleClass('is-related', Boolean(keep && keep.has(id) && id !== this.selected));
    }
    for (const path of this.paths || []) {
      path.toggleClass('is-active', Boolean(keep && keep.has(path.dataset.source) && keep.has(path.dataset.target)));
    }
  }
}

// Keep labels and hit targets stationary while the network moves underneath.
const MAP_TYPES = {
  projects: { name: 'Project', color: '#ffb45c', radius: 21 },
  sessions: { name: 'AI session', color: '#54dfff', radius: 9 },
  memories: { name: 'Memory', color: '#bf9aff', radius: 6 },
  files: { name: 'File', color: '#5bf2bf', radius: 5 },
};
const TURN = 2 * Math.PI;

function mapElement(parent, tag, cls, label) {
  const element = parent.ownerDocument.createElement(tag);
  element.className = 'hcm-' + cls;
  if (label != null) element.textContent = label;
  parent.appendChild(element);
  return element;
}

function mapButton(parent, label, action, cls = 'button') {
  const button = mapElement(parent, 'button', cls, label);
  button.type = 'button';
  button.onclick = action;
  return button;
}

function mapTitle(type, item) {
  if (type === 'projects') return item.name;
  if (type === 'memories') return item.text || item.kind || 'Memory';
  if (type === 'files') return item.label || item.path;
  const agent = AGENTS[item.agent] || item.agent || 'Session';
  return agent + ' · ' + (item.title || item.model || ago(item.updated_at) || item.status);
}

function spherePoint(index, count, radius, phase = 0) {
  const depth = 1 - 2 * (index + 0.5) / count;
  const angle = phase + index * 2.39996323;
  const ring = Math.sqrt(1 - depth * depth);
  return [radius * ring * Math.cos(angle), radius * ring * Math.sin(angle), radius * depth];
}

// The dual of a subdivided icosahedron closes a hexagonal grid with
// twelve pentagons. Each cell center is a possible position for a record.
function globeGrid(frequency) {
  const phi = (1 + Math.sqrt(5)) / 2;
  const vertices = [];
  for (const a of [-1, 1]) for (const b of [-phi, phi]) {
    vertices.push([0, a, b], [a, b, 0], [b, 0, a]);
  }
  const unit = v => v.map(n => n / Math.hypot(...v));
  const near = (a, b) => Math.hypot(...a.map((n, i) => n - b[i])) < 2.01;
  const cells = [], corners = [], segments = [], panels = [];
  const ids = new Map(), sides = new Map();
  function triangle(a, b, c) {
    const center = unit(cells[a].map((n, i) => n + cells[b][i] + cells[c][i]));
    const id = corners.push(center) - 1;
    for (const [u, v] of [[a,b], [b,c], [c,a]]) {
      (panels[u] ||= []).push(id);
      const key = Math.min(u,v) + ':' + Math.max(u,v);
      if (sides.has(key)) segments.push([sides.get(key), id]);
      else sides.set(key, id);
    }
  }
  for (const [i, a] of vertices.entries()) {
    for (let j = i + 1; j < vertices.length; j++) {
      const b = vertices[j];
      if (!near(a,b)) continue;
      for (const c of vertices.slice(j + 1)) {
        if (!near(a,c) || !near(b,c)) continue;
        const point = (u, v) => {
          const p = unit(a.map((n, k) => n*(frequency-u-v) + b[k]*u + c[k]*v));
          const key = p.map(n => Math.round(n*1e6)).join(',');
          if (!ids.has(key)) ids.set(key, cells.push(p) - 1);
          return ids.get(key);
        };
        for (let u = 0; u < frequency; u++) for (let v = 0; u + v < frequency; v++) {
          const m = point(u+1, v), n = point(u, v+1);
          triangle(point(u, v), m, n);
          if (u + v + 2 <= frequency) triangle(m, n, point(u+1, v+1));
        }
      }
    }
  }
  // Order the corners in each cell's tangent plane before insetting them.
  const tiles = panels.map((ids, i) => {
    const axis = cells[i];
    const u = perpendicular(axis);
    const v = cross(axis,u);
    const angle = k => Math.atan2(dot(v,corners[k]),dot(u,corners[k]));
    return ids.sort((a,b) => angle(a)-angle(b)).map(k =>
      unit(axis.map((n,j) => 0.12*n + 0.88*corners[k][j])));
  });
  return { cells, corners, segments, tiles };
}

// One eased camera transform drives both the scene and its motion blur.
function focusCamera(from, to, span, start) {
  const stops = Math.log2(to.zoom / from.zoom);
  const pan = Math.hypot(to.panX-from.panX, to.panY-from.panY) / span;
  const duration = Math.min(1.1, 0.26 + 0.26*Math.abs(stops) + 0.32*pan);
  return { from, to, stops, start, duration };
}

function cameraAt(move, time) {
  const t = Math.max(0, Math.min(1, (time-move.start)/move.duration));
  const progress = t*t*(3-2*t);
  const { from, to, stops } = move;
  return {
    progress,
    zoom: progress === 1 ? to.zoom : from.zoom * 2**(stops*progress),
    panX: from.panX*(1-progress) + to.panX*progress,
    panY: from.panY*(1-progress) + to.panY*progress,
  };
}

function dot(a,b) { return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]; }

function cross(a,b) {
  return [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
}

function perpendicular(axis) {
  const v = cross(axis, Math.abs(axis[2]) < 0.88 ? [0,0,1] : [0,1,0]);
  const norm = Math.hypot(...v) || 1;
  return v.map(n => n/norm);
}

// Bend in world space so orbiting reveals the depth of each route. Cache
// projected samples on camera changes, then reuse them on animation frames.
function traceRoute(edge, project, steps) {
  const { a, b, phase } = edge;
  const delta = b.xyz.map((n,i) => n - a.xyz[i]);
  const distance = Math.hypot(...delta);
  const axis = delta.map(n => n/(distance || 1));
  const u = perpendicular(axis), v = cross(axis,u);
  const sign = phase < 0.5 ? -1 : 1;
  const bend = sign * Math.min(0.23, distance*(0.17 + 0.11*Math.sin(phase*TURN)**2));
  const start = project(a.xyz), end = project(b.xyz);
  const points = [];
  let length = 0;
  for (let k=0; k<=steps; k++) {
    const t = k/steps, wave = 4*t*(1-t)*bend;
    const p = project(a.xyz.map((n,i) => n + t*delta[i] +
      wave*(u[i] + v[i]*(0.26 + 0.38*Math.sin(TURN*t+phase*TURN)))));
    // During a layout change the two ends may still be moving independently.
    p.x += (a.x-start.x)*(1-t) + (b.x-end.x)*t;
    p.y += (a.y-start.y)*(1-t) + (b.y-end.y)*t;
    // A route pointing almost down the camera axis would otherwise fold
    // back through its own mouth. Limit its deviation in screen space.
    const mx = a.x + (b.x-a.x)*t, my = a.y + (b.y-a.y)*t;
    const deviation = Math.hypot(p.x-mx,p.y-my);
    const limit = Math.hypot(b.x-a.x,b.y-a.y)*0.32;
    const ratio = limit / Math.max(0.001, Math.hypot(limit, deviation));
    p.x = mx + (p.x-mx)*ratio;
    p.y = my + (p.y-my)*ratio;
    const prev = points[k-1];
    if (prev) length += Math.hypot(p.x-prev.x, p.y-prev.y);
    points.push({ x:p.x, y:p.y, distance:length });
  }
  // Resample by distance so a particle never stalls on a foreshortened bend.
  let j = 1;
  const path = points.map((_,i) => {
    const d = length*i/steps;
    while (j<steps && points[j].distance<d) j++;
    const p = points[j-1], q = points[j];
    const f = (d-p.distance)/(q.distance-p.distance || 1);
    return { x:p.x+(q.x-p.x)*f, y:p.y+(q.y-p.y)*f };
  });
  for (const [i,p] of path.entries()) {
    const m = path[i-1] || p, n = path[i+1] || p;
    const l = Math.hypot(n.x-m.x, n.y-m.y) || 1;
    p.dx = (n.x-m.x)/l;
    p.dy = (n.y-m.y)/l;
  }
  return { path, length };
}

function along(path,t) {
  const at = t*(path.length-1);
  const i = Math.floor(at), p = path[i], q = path[i+1] || p;
  return { x:p.x+(q.x-p.x)*(at-i), y:p.y+(q.y-p.y)*(at-i) };
}

function linkPhase(key) {
  let value = 2166136261;
  for (const char of key) value = Math.imul(value ^ char.charCodeAt(0), 16777619);
  return (value >>> 0) / 4294967296;
}

// Rank only recorded edges. Busy maps keep their strongest bridges while
// secondary routes remain visible as fine filaments.
function rankRoutes(connections) {
  const score = ({a,b,link}) => (a.type === 'projects' ? 4 : 0)
    + 2*Math.log2(1+b.neighbors.size)
    + Math.log2(1+(link.reads || 0)+(link.edits || 0)+(link.failed || 0));
  const ranked = connections.map(edge => ({ edge, value:score(edge) }))
    .sort((a,b) => b.value-a.value || a.edge.key.localeCompare(b.edge.key));
  const bridges = Math.min(32, Math.ceil(2.2*Math.sqrt(ranked.length)));
  ranked.forEach(({edge}, i) => {
    edge.primary = i < bridges;
    edge.strands = i < 120;
  });
}

function skyRandom(seed) {
  return () => (seed = seed * 16807 % 2147483647) / 2147483647;
}

function spaceTexture(doc, kind) {
  const sun = kind === 'sun';
  const canvas = doc.createElement('canvas');
  const w = canvas.width = 320;
  const h = canvas.height = 320;
  const ctx = canvas.getContext('2d');
  const cloud = kind === 'cloud';
  const random = skyRandom(39217);
  const grid = Float32Array.from({ length: 65536 }, random);
  function noise(x, y) {
    const i = Math.floor(x), j = Math.floor(y);
    let a = x - i, b = y - j;
    a *= a * (3 - 2*a);
    b *= b * (3 - 2*b);
    const n = (i + j * 256) & 65535;
    return (grid[n] * (1-a) + grid[(n+1)&65535] * a) * (1-b)
      + (grid[(n+256)&65535] * (1-a) + grid[(n+257)&65535] * a) * b;
  }
  function clouds(x, y) {
    let v = 0, gain = 0.51;
    for (let i = 0; i < 8; i++) {
      v += gain * noise(x, y);
      const u = x * 1.73 + y * 1.09;
      y = y * 1.73 - x * 1.09 + 33;
      x = u + 15;
      gain *= 0.53;
    }
    return v;
  }
  const image = ctx.createImageData(w, h);
  const px = image.data;
  for (let j = 0, p = 0; j < h; j++) {
    for (let i = 0; i < w; i++, p += 4) {
      const x = 2*i/w - 1, y = 2*j/h - 1;
      const rr = x*x + y*y;
      if (rr > 1) continue;
      const z = Math.sqrt(1-rr);
      if (cloud) {
        const f = clouds(2.2*x+1, 2.2*y+3);
        const wisps = clouds(4*x+f*3, 6*y-2*f);
        const density = Math.max(0,0.65*wisps + 0.35*f-0.31);
        px[p] = 45+110*wisps;
        px[p+1] = 110+95*f;
        px[p+2] = 245;
        px[p+3] = Math.min(170, 1250*density*density)*(1-rr)**2;
        continue;
      }
      const t = clouds(x*6+z*1.5,y*6+3);
      const grit = noise(x*95,y*95);
      if (sun) {
        const fire = 0.2 + 0.9*t + 0.17*grit + 0.26*z;
        px[p] = 342*fire;
        px[p+1] = 232*fire;
        px[p+2] = 140*fire**3;
      } else {
        const light = Math.max(0, x*0.62-y*0.68-z*0.36 + (grit-0.5)*0.15);
        const stone = (0.12 + t*t*2.2 + grit*0.24)*light;
        const rim = Math.exp(-z*8) * light;
        px[p] = 3 + 155*stone + rim*97;
        px[p+1] = 6 + 178*stone + rim*143;
        px[p+2] = 10 + 202*stone + rim*195;
      }
      px[p+3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  if (!sun && !cloud) {
    // Shallow crater shadows follow the key light.
    ctx.globalCompositeOperation = 'source-atop';
    for (let i = 0; i < 1750; i++) {
      const x = random()*w, y = random()*h, r = 0.6 + random()**6 * 10;
      const light = (x-y)/w;
      if (light < 0.19) continue;
      ctx.globalAlpha = Math.min(1,(light-0.19)*1.65);
      ctx.fillStyle = '#d8e9f81a';
      ctx.beginPath(); ctx.arc(x+r*0.17,y-r*0.17,r,0,TURN); ctx.fill();
      ctx.fillStyle = '#07091559';
      ctx.beginPath(); ctx.arc(x,y,r,0,TURN); ctx.fill();
    }
  }
  return canvas;
}

class ActivityMap {
  constructor(parent, data, actions) {
    this.actions = actions;
    this.root = mapElement(parent, 'div', 'root');
    this.win = parent.ownerDocument.defaultView;
    this.motion = actions.motion ?? !this.win.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.flow = actions.flow ?? true;
    this.load(data);
    this.buildView(parent);
  }

  load(data, previous) {
    const priorEdges = new Map((this.edges || []).map(edge => [edge.key, edge]));
    const compare = previous && previous !== data;
    this.hasEvents = data.files.some(item => item.reads != null);
    this.nodes = new Map();
    for (const type of Object.keys(MAP_TYPES)) {
      for (const item of data[type]) {
        const title = mapTitle(type, item);
        const style = type === 'projects' ? { ...MAP_TYPES[type], name: KINDS[kindOf(item)].label, color: KINDS[kindOf(item)].color }
          : MAP_TYPES[type];
        this.nodes.set(item.id, { ...style, type, item, id: item.id, title, neighbors: new Set(), activity: new Map(),
          search: [title, item.path, item.project, item.kind, item.model, item.status,
            type === 'files' ? fileSummary(item) : ''].join(' ').toLowerCase() });
      }
    }
    this.edges = [];
    for (const link of withProjectFiles(data)) {
      const a = this.nodes.get(link.source);
      const b = this.nodes.get(link.target);
      if (!a || !b || a.neighbors.has(b)) continue;
      a.neighbors.add(b);
      b.neighbors.add(a);
      if (b.type === 'files' && link.reads != null) {
        a.activity.set(b, link);
        b.activity.set(a, link);
      }
      const key = JSON.stringify([link.source, link.target]);
      const prior = priorEdges.get(key);
      const old = prior?.link;
      const changed = !!compare && (!old || link.latest !== old.latest ||
        (b.type === 'files' && ['reads', 'edits', 'failed', 'other'].some(k => link[k] > (old[k] || 0))) ||
        (b.type === 'sessions' && b.item.actions > prior.b.item.actions));
      const failure = link.failed > (old?.failed || 0);
      // A busy session can change again before a particle reaches its target.
      // Retain in-flight markers, including across unrelated snapshot updates.
      const flashes = compare ? (prior?.flashes || []).filter(f => this.elapsed - f.start < 2.5) : [];
      if (changed && this.motion) {
        flashes.push({ start: this.elapsed, color: failure ? '#ff8679' : '#ffce79', duration: 1.65 });
      }
      this.edges.push({ a, b, link, changed, key, phase: linkPhase(key), flashes: flashes.slice(-4) });
    }
    // Pair simultaneous changes from a single snapshot. Keep the two
    // stages in order even if a second update arrives during transit.
    const incoming = new Map(this.edges.filter(e => e.b.type === 'sessions').map(e => [e.b,e]));
    for (const edge of this.edges) {
      const parent = incoming.get(edge.a);
      if (!parent) continue;
      edge.phase = (parent.phase + 0.5) % 1;
      if (!this.motion || !parent.changed || !edge.changed) continue;
      parent.flashes.at(-1).duration = 0.95;
      edge.flashes.at(-1).start += 0.95;
      edge.flashes.at(-1).duration = 1.15;
    }
  }

  update(data, previous) {
    const { yaw, pitch, zoom, panX, panY, filter, eventFilter } = this;
    const query = this.input.value, scroll = this.list.scrollTop, start = this.input.selectionStart;
    const end = this.input.selectionEnd;
    const selected = this.selected?.id;
    this.load(data, previous);
    this.focus(selected, false);
    if (selected && !this.selected) this.resetCamera();
    else Object.assign(this, { yaw, pitch, zoom, panX, panY });
    Object.assign(this, { filter, eventFilter: this.hasEvents ? eventFilter : '' });
    this.input.value = query;
    this.input.setSelectionRange(start, end);
    this.listItems();
    this.list.scrollTop = scroll;
  }

  buildView(parent) {
    this.stage = mapElement(this.root, 'div', 'stage');
    this.overlay = mapElement(this.stage, 'canvas', 'pulses');
    this.overlay.setAttribute('aria-hidden', 'true');
    this.canvas = mapElement(this.stage, 'canvas', 'scene');
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('aria-label', '3D map. Arrows rotate, plus and minus zoom, Escape returns to overview. Use the list to select an item.');
    this.elapsed = 0;
    const caption = mapElement(this.stage, 'div', 'caption');
    mapElement(caption, 'div', 'eyebrow', 'PROJECT STAR MAP');
    this.heading = mapElement(caption, 'div', 'heading');
    this.summary = mapElement(caption, 'div', 'summary');
    this.legend = mapElement(caption, 'div', 'legend');
    this.guide = mapElement(this.legend, 'span', 'guide', 'Recorded flow');
    mapElement(this.legend, 'span', 'fresh', 'New activity');
    mapElement(this.legend, 'span', 'failure', 'Failure');
    this.tip = mapElement(this.stage, 'div', 'tip');
    this.tip.hidden = true;
    const controls = mapElement(this.stage, 'div', 'controls');
    mapButton(controls, '−', () => this.zoomBy(0.8)).title = 'Zoom out';
    mapButton(controls, '+', () => this.zoomBy(1.25)).title = 'Zoom in';
    mapButton(controls, 'Reset view', () => this.resetCamera());
    this.pause = mapButton(controls, '', () => {
      this.motion = !this.motion;
      if (!this.motion) {
        this.finishMove();
        for (const edge of this.edges) edge.flashes.length = 0;
      }
      this.actions.setMotion(this.motion);
      this.animate();
    });
    this.pause.title = 'Toggle network animation';
    const flow = mapButton(controls, '', () => {
      this.flow = !this.flow;
      this.actions.setFlow?.(this.flow);
      updateFlow();
      this.animate();
    });
    const updateFlow = () => {
      flow.textContent = this.flow ? 'Flow on' : 'Flow off';
      flow.setAttribute('aria-pressed', String(this.flow));
      flow.title = 'Loop direction markers along recorded links. New activity is highlighted separately.';
    };
    updateFlow();
    this.dust = true;
    this.names = NAMES[this.actions.names] ? this.actions.names : 'auto';
    const mesh = mapButton(controls, 'Mesh on', () => {
      this.dust = !this.dust;
      mesh.textContent = this.dust ? 'Mesh on' : 'Mesh off';
      this.requestDraw();
    });
    mesh.title = 'Show or hide file contours, orbits and bridge details';
    const names = mapButton(controls, NAMES[this.names], () => {
      this.names = { auto: 'all', all: 'off', off: 'auto' }[this.names];
      names.textContent = NAMES[this.names];
      this.actions.setNames?.(this.names);
      this.requestDraw();
    });
    names.title = 'Auto: names for projects and close-ups. All: every name. Off: no names; hover to identify.';
    mapElement(this.stage, 'div', 'hint', 'Drag to orbit  ·  Scroll to zoom  ·  Select to explore');
    this.panel = mapElement(this.root, 'div', 'panel');
    this.detail = mapElement(this.panel, 'div', 'detail');
    this.input = mapElement(this.panel, 'input', 'search');
    this.input.type = 'search';
    this.input.placeholder = 'Find a project, memory or file';
    this.input.setAttribute('aria-label', 'Search all loaded items');
    this.input.oninput = () => this.listItems();
    this.filters = mapElement(this.panel, 'div', 'filters');
    {
      this.key = mapElement(this.panel, 'div', 'key');
      this.key.title = 'Filter file events. Dashed lines show reads without edits. Thick lines show edits. Coral marks failures.';
      for (const [field, label] of [['reads', '┄ Reads'], ['edits', '━ Edits'], ['failed', '● Failures']]) {
        const button = mapButton(this.key, label, () => {
          this.eventFilter = this.eventFilter === field ? '' : field;
          this.filter = '';
          this.listItems();
        }, 'event');
        button.dataset.field = field;
        button.style.setProperty('--node-color', field === 'failed' ? '#ff8679' : '#76efc5');
      }
    }
    this.listTitle = mapElement(this.panel, 'div', 'list-title');
    this.list = mapElement(this.panel, 'div', 'list');
    this.list.onclick = event => {
      const row = event.target.closest('button');
      if (row) {
        this.focus(row.dataset.key);
        this.canvas.focus({ preventScroll: true });
      }
    };
    this.bindCamera();
    this.observer = new this.win.ResizeObserver(() => this.resize());
    this.observer.observe(this.stage);
    this.visibility = new this.win.IntersectionObserver(([entry]) => {
      this.visible = entry.isIntersecting;
      this.animate();
    });
    this.visibility.observe(this.stage);
    this.onVisibility = () => this.animate();
    parent.ownerDocument.addEventListener('visibilitychange', this.onVisibility);
  }

  destroy() {
    this.destroyed = true;
    this.observer.disconnect();
    this.visibility.disconnect();
    this.root.ownerDocument.removeEventListener('visibilitychange', this.onVisibility);
    this.win.cancelAnimationFrame(this.frame);
    this.win.cancelAnimationFrame(this.pending);
  }

  focus(id, travel = true) {
    const node = this.nodes.get(id);
    if (travel && node && node === this.selected) return;
    const returning = !node && this.selected;
    const anchor = node || this.selected;
    const canMove = travel && this.motion && this.shown?.has(anchor) && Number.isFinite(anchor?.x);
    const before = canMove && new Map([...this.shown].filter(n => Number.isFinite(n.x)).map(n =>
      [n.id, { x:n.x, y:n.y, r:n.r, color:n.color }]));
    if (travel && node && !this.selected && this.zoom) {
      this.overview = { zoom:this.zoom, panX:this.panX, panY:this.panY, yaw:this.yaw, pitch:this.pitch };
    }
    this.selected = node;
    this.actions.select(node?.id || null);
    this.input.value = '';
    this.filter = '';
    this.eventFilter = '';
    this.detail.replaceChildren();
    this.heading.textContent = node?.title || 'Overview';
    this.heading.title = this.heading.textContent;
    this.tip.hidden = true;
    if (node) {
      mapButton(this.detail, '← All activity', () => this.focus(null), 'back');
      const kind = mapElement(this.detail, 'div', 'eyebrow', node.type === 'projects' ? node.name : node.item.kind || node.name);
      kind.style.color = node.color;
      mapElement(this.detail, 'div', 'name', node.title);
      const item = node.item;
      const meta = {
        projects: [item.root, plural(item.sessions, 'session') + ' shown', plural(item.all_sessions || 0, 'session') + ' in total'],
        sessions: [item.project, item.status, item.model, ago(item.updated_at), plural(item.actions, 'action')],
        memories: [item.project, ago(item.created_at)],
        files: [item.path, fileSummary(item), ago(item.latest)],
      };
      const description = meta[node.type].filter(Boolean).join(' · ');
      mapElement(this.detail, 'div', 'meta', description);
      if (node.type === 'files' && item.path) {
        mapButton(this.detail, 'Open file', () => this.actions.open(item.path));
      }
      if (node.type === 'projects' && this.actions.openProject && this.actions.current !== item.project) {
        mapButton(this.detail, 'Open ' + KINDS[kindOf(item)].label.toLowerCase(), () => this.actions.openProject(item.project));
      }
      const copy = mapButton(this.detail, 'Copy context', async () => {
        const lines = [node.name + ' · ' + node.title, description];
        for (const neighbor of node.neighbors) {
          const activity = node.activity.get(neighbor);
          lines.push([neighbor.name, neighbor.item.path || neighbor.title, activity && fileSummary(activity)]
            .filter(Boolean).join(' · '));
        }
        try {
          await this.win.navigator.clipboard.writeText(lines.join('\n'));
          copy.textContent = 'Copied';
        } catch {
          copy.textContent = 'Clipboard unavailable';
        }
      });
      copy.title = 'Copy this item and its direct connections, including local paths and memory excerpts';
    }
    this.layout();
    this.listItems();
    if (!travel) return;
    this.jump = null;
    if (!this.zoom) this.resetCamera();
    const to = returning && this.overview ? this.overview :
      { zoom:node ? 1.65 : 1, panX:0, panY:0, yaw:this.yaw, pitch:this.pitch };
    if (!canMove) {
      Object.assign(this, to);
      return;
    }
    const from = { zoom:this.zoom, panX:anchor.x-this.w/2, panY:anchor.y-this.h/2 };
    const move = focusCamera(from, to, Math.min(this.w,this.h), this.elapsed);
    this.jump = { ...move, before, anchor:anchor.id };
    this.yaw = to.yaw;
    this.pitch = to.pitch;
    Object.assign(this, from);
  }

  layout() {
    const center = this.selected;
    const origin = [0, 0, 0];
    this.shown = new Set();
    const place = (node, pos) => {
      if (this.shown.has(node)) return;
      node.xyz = pos;
      node.tile = null;
      this.shown.add(node);
    };
    const frequency = this.nodes.size > 320 ? 9 : 6;
    if (this.frequency !== frequency) {
      this.frequency = frequency;
      this.globe = globeGrid(frequency);
    }
    const free = new Set(this.globe.cells.keys());
    // Allocate each outer item a unique cell, keeping related branches in
    // adjacent sectors. Use the same layout regardless of camera rotation.
    const outer = (node, angle, depth) => {
      if (this.shown.has(node)) return;
      const radial = Math.sqrt(1-depth*depth);
      const x = radial*Math.cos(angle), y = radial*Math.sin(angle);
      let best, score = -Infinity;
      for (const index of free) {
        const cell = this.globe.cells[index];
        const dot = x*cell[0]+y*cell[1]+depth*cell[2];
        if (dot > score) { score = dot; best = index; }
      }
      free.delete(best);
      const point = this.globe.cells[best] || [x,y,depth];
      place(node, center ? point.map(n => n*0.56) : point);
      if (node.type === 'files') node.tile = this.globe.tiles[best];
    };
    const sorted = items => [...items].sort((a,b) => a.id.localeCompare(b.id));
    if (center) {
      place(center, origin);
      const adjacent = sorted(center.neighbors);
      adjacent.forEach((node,i) => {
        const depth = adjacent.length > 9 ? 1-2*(i+0.5)/adjacent.length : 0.48*Math.cos(i*2.4);
        outer(node, 0.25 + i*(adjacent.length > 9 ? 2.399963 : TURN/adjacent.length), depth);
      });
    } else {
      const projects = sorted([...this.nodes.values()].filter(n => n.type === 'projects'));
      const sector = TURN / Math.max(1, projects.length);
      projects.forEach((project, i) => {
        const angle = sector*i - 0.43;
        const hub = projects.length === 1 ? origin : projects.length > 7
          ? spherePoint(i, projects.length, 0.56)
          : [0.42*Math.cos(angle), 0.42*Math.sin(angle), 0.1*Math.sin(i*3)];
        place(project, hub);
        // Files first, on the upper half of the project's sector. AI sessions sit
        // just below the equator and their memories and chats on the lower half,
        // so a file and the decisions that touched it never share a band.
        const branch = sorted(project.neighbors);
        const band = (k, count, sign) => sign*(0.22 + 0.72*(k+0.5)/count);
        const across = (k, count) => angle + ((k+0.5)/count-0.5)*sector;
        const files = branch.filter(n => n.type === 'files');
        files.forEach((file,k) => outer(file, across(k, files.length), band(k, files.length, 1)));
        const sessions = branch.filter(n => n.type === 'sessions');
        sessions.forEach((child,j) => {
          const theta = across(j, sessions.length);
          const distance = 0.63 + 0.09*Math.cos(2.4*j+i);
          place(child,[distance*Math.cos(theta),distance*Math.sin(theta),-0.12-0.1*Math.sin(2.4*j+i)]);
          const leaves = sorted([...child.neighbors].filter(n => n.type === 'memories' || n.type === 'files'));
          leaves.forEach((leaf,k) => {
            const shift = ((k+0.5)/leaves.length - 0.5);
            const azimuth = theta + shift*Math.min(0.88,sector/sessions.length);
            outer(leaf, azimuth, band(k, leaves.length, leaf.type === 'files' ? 1 : -1));
          });
        });
        const notes = branch.filter(n => n.type === 'memories');
        notes.forEach((note,k) => outer(note, across(k, notes.length), band(k, notes.length, -1)));
      });
    }
    this.connections = this.edges.filter(edge => this.shown.has(edge.a) && this.shown.has(edge.b));
    rankRoutes(this.connections);
    this.setStatus(this.status || 'Snapshot');
  }

  setStatus(status) {
    this.status = status;
    this.summary.textContent = this.shown.size
      ? plural(this.connections.length, 'recorded connection') + ' · ' + status
      : 'No activity in this period. Try All time or choose a project.';
  }

  listItems() {
    const query = this.input.value.trim().toLowerCase();
    const pool = query ? [...this.nodes.values()].filter(n => n.search.includes(query))
      : [...this.shown].filter(n => n !== this.selected);
    if (!query) pool.sort((a, b) => b.radius - a.radius);
    const activityFor = node => this.selected?.activity.get(node) || (node.type === 'files' ? node.item : null);
    const rows = pool.filter(n => (!this.filter || n.type === this.filter)
      && (!this.eventFilter || activityFor(n)?.[this.eventFilter]));
    if (this.key) {
      this.key.hidden = !this.hasEvents || (!query && !!this.selected && !this.selected.activity.size && !this.eventFilter);
      for (const button of this.key.children) {
        button.setAttribute('aria-pressed', String(this.eventFilter === button.dataset.field));
      }
    }
    this.filters.replaceChildren();
    for (const [type, style] of Object.entries(MAP_TYPES)) {
      const count = pool.filter(n => n.type === type).length;
      const label = { projects: 'Projects', sessions: 'Sessions', memories: 'Memories', files: 'Files' }[type];
      const button = mapButton(this.filters, label + ' · ' + count, () => {
        this.filter = this.filter === type ? '' : type;
        this.eventFilter = '';
        this.listItems();
        this.filters.querySelector('[data-type="' + type + '"]').focus();
      }, 'filter');
      button.dataset.type = type;
      button.style.setProperty('--node-color', style.color);
      button.setAttribute('aria-pressed', String(this.filter === type));
    }
    this.listTitle.textContent = (query ? 'Search results' : this.selected ? 'Connected items' : 'All items') + '  /  ' + rows.length;
    this.list.replaceChildren();
    this.list.scrollTop = 0;
    if (!rows.length) mapElement(this.list, 'div', 'meta', 'No matching items');
    for (const node of rows) {
      const row = mapElement(this.list, 'button', 'row');
      row.dataset.key = node.id;
      row.style.setProperty('--node-color', node.color);
      mapElement(row, 'span', 'label', node.title);
      const activity = this.selected?.activity.get(node);
      const base = node.item.path || (node.type === 'projects' ? plural(node.item.sessions, 'session') : node.item.project);
      const sub = activity ? [fileSummary(activity), ago(activity.latest), base].filter(Boolean).join(' · ')
        : node.type === 'files' ? fileSummary(node.item) + ' · ' + base : base;
      mapElement(row, 'span', 'sub', sub);
      row.title = node.name + ' · ' + node.title + '\n' + sub;
    }
    this.matches = this.filter || query || this.eventFilter ? new Set(rows) : null;
    this.requestDraw();
  }

  finishMove() {
    if (!this.jump) return;
    Object.assign(this, this.jump.to);
    this.jump = null;
    this.requestDraw();
  }

  resetCamera() {
    this.jump = null;
    this.zoom = this.selected ? 1.65 : 1;
    this.panX = this.panY = 0;
    this.yaw = -0.18;
    this.pitch = 0.13;
    this.requestDraw();
  }

  zoomBy(factor) {
    this.jump = null;
    this.zoom = Math.max(0.55, Math.min(4, this.zoom * factor));
    this.tip.hidden = true;
    this.requestDraw();
  }

  bindCamera() {
    const canvas = this.canvas;
    let drag;
    const hit = event => {
      const rect = canvas.getBoundingClientRect();
      const x = event.clientX - rect.left, y = event.clientY - rect.top;
      return this.targets?.find(t => x >= t.left && x <= t.right && y >= t.top && y <= t.bottom)?.node;
    };
    canvas.onpointerdown = event => {
      if (event.button !== 0) return;
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(event.pointerId);
      drag = { x: event.clientX, y: event.clientY, yaw: this.yaw, pitch: this.pitch,
        pan: event.shiftKey, panX: this.panX, panY: this.panY };
      this.tip.hidden = true;
    };
    canvas.onpointermove = event => {
      if (drag) {
        const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) < 4) return;
        this.jump = null;
        drag.moved = true;
        if (drag.pan) {
          this.panX = drag.panX + dx;
          this.panY = drag.panY + dy;
        } else {
          this.yaw = drag.yaw + dx * 0.008;
          this.pitch = drag.pitch - dy * 0.008;
        }
        this.requestDraw();
        return;
      }
      const node = hit(event);
      canvas.style.cursor = node ? 'pointer' : 'grab';
      this.tip.hidden = !node;
      if (node) {
        const activity = this.selected?.activity.get(node);
        const summary = activity || (node.type === 'files' && node.item);
        this.tip.textContent = [node.name, node.item.path || node.title, summary && fileSummary(summary)].filter(Boolean).join(' · ');
        this.tip.style.left = Math.max(6, Math.min(this.w - this.tip.offsetWidth - 8, event.offsetX + 14)) + 'px';
        this.tip.style.top = Math.max(6, Math.min(this.h - this.tip.offsetHeight - 8, event.offsetY + 14)) + 'px';
      }
    };
    canvas.onpointerleave = () => { this.tip.hidden = true; };
    canvas.onpointerup = event => {
      if (drag && !drag.moved) this.focus(hit(event)?.id);
      drag = null;
    };
    canvas.onlostpointercapture = () => { drag = null; };
    canvas.onwheel = event => {
      event.preventDefault();
      this.zoomBy(Math.exp(-Math.max(-150, Math.min(150, event.deltaY)) * 0.002));
    };
    canvas.onkeydown = event => {
      if (event.key.startsWith('Arrow')) this.jump = null;
      switch (event.key) {
        case 'ArrowLeft': this.yaw -= 0.14; break;
        case 'ArrowRight': this.yaw += 0.14; break;
        case 'ArrowUp': this.pitch += 0.14; break;
        case 'ArrowDown': this.pitch -= 0.14; break;
        case '+': case '=': this.zoomBy(1.15); break;
        case '-': this.zoomBy(1 / 1.15); break;
        case 'Escape': this.focus(null); break;
        case 'Home': this.resetCamera(); break;
        default: return;
      }
      event.preventDefault();
      this.requestDraw();
    };
  }

  resize() {
    this.w = this.stage.clientWidth;
    this.h = this.stage.clientHeight;
    const ratio = Math.min(2, this.win.devicePixelRatio || 1);
    for (const layer of [this.canvas, this.overlay]) {
      layer.width = Math.round(this.w * ratio);
      layer.height = Math.round(this.h * ratio);
      layer.getContext('2d').setTransform(ratio, 0, 0, ratio, 0, 0);
    }
    this.requestDraw();
  }

  requestDraw() {
    if (this.pending || this.destroyed) return;
    this.pending = this.win.requestAnimationFrame(() => {
      this.pending = null;
      if (this.w && this.h) this.draw();
    });
  }

  project([x, y, z]) {
    const left = x * Math.cos(this.yaw) + z * Math.sin(this.yaw);
    const back = z * Math.cos(this.yaw) - x * Math.sin(this.yaw);
    const up = y * Math.cos(this.pitch) - back * Math.sin(this.pitch);
    const depth = back * Math.cos(this.pitch) + y * Math.sin(this.pitch);
    const scale = 3.8 / (3.8 - depth);
    return { x: this.w / 2 + this.panX + left * this.unit * scale,
      y: this.h / 2 + this.panY + up * this.unit * scale, scale, depth };
  }

  draw() {
    if (!this.jump || !this.worlds) this.drawScene();
    this.animate();
  }

  drawScene() {
    if (this.jump) {
      const { zoom, panX, panY, progress } = cameraAt(this.jump, this.elapsed);
      Object.assign(this, { zoom, panX, panY });
      this.jump.progress = progress;
      if (progress === 1) this.jump = null;
    }
    const ctx = this.canvas.getContext('2d');
    ctx.clearRect(0, 0, this.w, this.h);
    this.unit = Math.min(this.w * 0.445, this.h * 0.415) * this.zoom;
    this.targets = [];
    this.trails = [];
    this.worlds = [];
    this.overlay.getContext('2d').clearRect(0, 0, this.w, this.h);
    if (!this.shown.size) return;
    const nodes = [...this.shown];
    for (const node of nodes) {
      Object.assign(node, this.project(node.xyz));
      node.r = (node === this.selected ? 21 : node.radius) * node.scale * Math.sqrt(this.zoom);
      if (node.type === 'files') node.r *= 1+Math.min(1.35,0.46*Math.log2(node.neighbors.size || 1));
      node.dim = this.matches && !this.matches.has(node) && node !== this.selected;
      node.fade = 1;
      if (node === this.selected || node.type === 'projects') {
        const size = node === this.selected ? 0.21 : 0.105;
        node.r = Math.max(12, Math.min(72, this.unit * size * node.scale));
        this.worlds.push(node);
      }
      if (this.jump) {
        const { before, from, progress } = this.jump;
        const old = before.get(node.id);
        if (old) {
          const x = this.w/2+this.panX, y = this.h/2+this.panY;
          const scale = this.zoom/from.zoom;
          node.x += (x+(old.x-this.w/2-from.panX)*scale-node.x)*(1-progress);
          node.y += (y+(old.y-this.h/2-from.panY)*scale-node.y)*(1-progress);
          node.r = old.r*scale*(1-progress) + node.r*progress;
        } else node.fade = progress;
      }
    }
    this.drawNetwork(ctx, nodes);
    for (const edge of this.connections) {
      const { a, b, link } = edge;
      const fade = Math.min(a.fade,b.fade);
      const dim = this.eventFilter ? !link[this.eventFilter] || (!this.matches.has(a) && !this.matches.has(b))
        : this.matches && !this.matches.has(a) && !this.matches.has(b);
      const gradient = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
      gradient.addColorStop(0, a.color);
      gradient.addColorStop(1, link.failed ? '#ff8679' : b.color);
      ctx.strokeStyle = gradient;
      const steps = this.connections.length > 150 ? 20 : 48;
      Object.assign(edge, traceRoute(edge, p => this.project(p), steps));
      edge.bridge = this.dust && edge.primary && edge.length > 104;
      if (this.dust && !dim && edge.strands) this.drawBridge(ctx,edge,fade);
      const depth = Math.max(0.22, Math.min(0.77, 0.51+0.23*b.depth));
      ctx.globalAlpha = fade*(dim ? 0.055 : this.selected ? 0.85 : depth);
      ctx.lineWidth = link.edits ? 1.65 : a.type === 'projects' ? 1.1 : 0.85;
      if (link.reads && !link.edits) ctx.setLineDash([4, 4]);
      ctx.beginPath();
      for (const p of edge.path) ctx.lineTo(p.x,p.y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (!dim && fade > 0.5) this.trails.push(edge);
    }
    nodes.sort((a, b) => a.depth - b.depth);
    for (const node of nodes) this.drawNode(ctx, node);
    ctx.globalAlpha = 1;
    this.targets.reverse();
    this.labelNodes(ctx, nodes);
  }

  texture(kind) {
    this.textures ||= {};
    return this.textures[kind] ||= spaceTexture(this.root.ownerDocument, kind);
  }

  glow(ctx, x, y, r, color, opacity) {
    const halo = ctx.createRadialGradient(x,y,0,x,y,r);
    halo.addColorStop(0, color);
    halo.addColorStop(0.13, color + '93');
    halo.addColorStop(0.44, color + '2b');
    halo.addColorStop(1, color + '00');
    const alpha = ctx.globalAlpha;
    ctx.globalAlpha *= opacity;
    ctx.fillStyle = halo;
    ctx.fillRect(x-r,y-r,2*r,2*r);
    ctx.globalAlpha = alpha;
  }

  star(ctx, x, y, radius, color) {
    this.glow(ctx,x,y,7*radius,color,0.63);
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(x,y,radius,0,TURN); ctx.fill();
    ctx.fillStyle = '#fffef8';
    ctx.beginPath(); ctx.arc(x,y,0.54*radius,0,TURN); ctx.fill();
  }

  drawNode(ctx, node) {
    const { x, y, color, r } = node;
    const hub = node.type === 'projects' || node === this.selected;
    // Files no session touched are present but quiet: they come from the Code Map, not from activity.
    const quiet = node.item?.mapped && node !== this.selected ? 0.45 : 1;
    ctx.globalAlpha = node.fade*quiet*(node.dim ? 0.14 : Math.min(1, node.scale));
    if (hub) {
      const radius = r*0.4;
      this.glow(ctx,x,y,r*3.3,color,0.5);
      this.glow(ctx,x,y,r*1.4,color,0.96);
      const texture = node.type === 'projects' ? 'sun' : 'moon';
      ctx.drawImage(this.texture(texture), x-radius,y-radius,2*radius,2*radius);
      if (texture === 'sun') {
        this.glow(ctx,x,y,r*0.8,'#fff8cd',0.75);
        ctx.save();
        ctx.translate(x,y);
        ctx.scale(1,0.013);
        this.glow(ctx,0,0,r*3.7,'#ffe0ab',0.7);
        ctx.restore();
      }
    } else {
      if (node.type === 'files' && node.neighbors.size > 1) {
        this.glow(ctx,x,y,r*6,color,0.46);
        ctx.save();
        ctx.translate(x,y);
        ctx.rotate(-0.18);
        ctx.scale(1,0.055);
        this.glow(ctx,0,0,r*5.4,'#bbfff3',0.87);
        ctx.restore();
      }
      this.star(ctx, x, y, r*0.5, color);
    }
    const size = Math.max(9, hub ? r*0.65 : r);
    this.targets.push({ node, left: x - size, right: x + size, top: y - size, bottom: y + size });
  }

  labelNodes(ctx, nodes) {
    if (this.names === 'off') return;
    const priority = node => node === this.selected ? 20 : node.type === 'projects' ? 10 : node.depth;
    nodes.sort((a, b) => priority(b) - priority(a));
    const occupied = [...this.targets, { left: 0, top: 0, right: this.w * 0.69, bottom: 84 }];
    ctx.textBaseline = 'middle';
    for (const node of nodes) {
      if (node.dim || node.fade < 0.5 || node.x < 0 || node.x > this.w || node.y < 0 || node.y > this.h) continue;
      const hub = node === this.selected || node.type === 'projects';
      if (!hub && this.names !== 'all' && !this.selected && !this.matches && this.zoom < 1.35) continue;
      ctx.font = (hub ? '600 14px' : '500 12px') + ' "Segoe UI", sans-serif';
      const max = Math.min(this.w * 0.42, hub ? 220 : 157);
      let label = node.title;
      if (ctx.measureText(label).width > max) {
        label = label.slice(0, 40);
        while (label.length && ctx.measureText(label + '…').width > max) label = label.slice(0, -1);
        label += '…';
      }
      const width = ctx.measureText(label).width + 14;
      const gap = node.r * (hub ? 0.83 : 1) + 6;
      const { x, y } = node;
      for (const [left, top] of [[x - width/2, y + gap], [x - width/2, y - gap - 22],
        [x + gap, y - 11], [x - gap - width, y - 11]]) {
        const right = left + width, bottom = top + 22;
        if (left < 4 || right > this.w - 4 || top < 4 || bottom > this.h - 55) continue;
        if (occupied.some(box => box.node !== node && left < box.right + 2 && right > box.left - 2
          && top < box.bottom + 2 && bottom > box.top - 2 && (!hub || !box.node || box.label))) continue;
        ctx.fillStyle = '#01060aa0';
        ctx.beginPath();
        ctx.roundRect(left, top, width, 22, 5);
        ctx.fill();
        ctx.fillStyle = hub ? node.color : '#e1f0ff';
        ctx.fillText(label, left + 7, top + 11);
        const box = { left, top, right, bottom, node, label: true };
        occupied.push(box);
        this.targets.unshift(box);
        break;
      }
    }
  }

  drawBridge(ctx, edge, fade) {
    const { path, length, bridge, phase } = edge;
    if (length < 32) return;
    const reach = Math.min(19, length*0.105);
    const steps = path.length-1;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineWidth = 0.7;
    // Two intertwined filaments on a pinched tube. Rings are cross-sections
    // along the tangent, with a wider mouth at either end of a long link.
    const strands = bridge ? 12 : 2;
    for (let k=0; k<strands; k++) {
      ctx.globalAlpha = fade*(k<2 ? 0.56 : 0.16);
      ctx.beginPath();
      for (let i=0; i<=steps; i++) {
        const t = i/steps, p = path[i];
        const r = reach*(bridge ? 0.29 + Math.pow(2*t-1,4) : 0.46*Math.sin(t*Math.PI));
        const theta = TURN*(phase + (k%2)/2 + Math.floor(k/2)/strands + t*(bridge ? 1.35 : 1.08));
        const u = r*Math.cos(theta), v = 0.32*r*Math.sin(theta);
        ctx.lineTo(p.x - p.dy*u + p.dx*v, p.y + p.dx*u + p.dy*v);
      }
      ctx.stroke();
    }
    ctx.beginPath();
    for (let i=0; i<=steps; i+=bridge ? 2 : 4) {
      const t = i/steps, p = path[i];
      if (bridge) {
        const r = reach*(0.29 + Math.pow(2*t-1,4));
        ctx.moveTo(p.x + p.dx*r*0.32,p.y + p.dy*r*0.32);
        ctx.ellipse(p.x,p.y,r*0.32,r,Math.atan2(p.dy,p.dx),0,TURN);
      } else {
        const r = reach*0.46*Math.sin(t*Math.PI);
        const theta = TURN*(phase + t*1.08);
        const x = r*(0.32*p.dx*Math.sin(theta) - p.dy*Math.cos(theta));
        const y = r*(0.32*p.dy*Math.sin(theta) + p.dx*Math.cos(theta));
        ctx.moveTo(p.x-x,p.y-y);
        ctx.lineTo(p.x+x,p.y+y);
      }
    }
    ctx.globalAlpha = fade*(bridge ? 0.29 : 0.39);
    ctx.stroke();
    ctx.restore();
  }

  drawNetwork(ctx, nodes) {
    if (!this.dust) return;
    // Only occupied file cells leave a contour. Empty space stays black.
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const scale = this.selected ? 0.56 : 1;
    const fade = this.jump?.progress ?? 1;
    // Dust follows each populated cluster in 3D. No fixed backdrop.
    for (const node of nodes) {
      if (node.type !== 'sessions' || node.dim || node.neighbors.size < 3) continue;
      const count = Math.min(84, 5*node.neighbors.size);
      const random = skyRandom(1+Math.floor(linkPhase(node.id)*2147483645));
      const radius = (0.12+count*0.003)*scale;
      const size = radius*node.scale*this.unit;
      ctx.save();
      ctx.translate(node.x,node.y);
      ctx.rotate(this.yaw*0.5+random()*TURN);
      ctx.globalAlpha = fade*Math.min(0.56, 0.12+count/150);
      ctx.drawImage(this.texture('cloud'), -size*2,-size*1.48,size*4,size*2.96);
      ctx.restore();
      const center = this.project(node.xyz);
      for (let i=0; i<count; i++) {
        const d = spherePoint(i,count,radius*(0.36+random()),random()*TURN);
        const p = this.project(node.xyz.map((n,k) => n+d[k]));
        const r = 0.25+random()**4*0.8;
        ctx.globalAlpha = fade*(0.2+random()*0.65);
        ctx.fillStyle = i%5 ? '#b1dcff' : '#ffdfae';
        ctx.beginPath();
        ctx.arc(p.x+node.x-center.x,p.y+node.y-center.y,r,0,TURN);
        ctx.fill();
      }
    }
    for (const node of nodes) {
      if (!node.tile || node.dim) continue;
      const center = this.project(node.xyz);
      const points = node.tile.map(c => {
        const p = this.project(c.map(n => n*scale));
        return { x:p.x+node.x-center.x, y:p.y+node.y-center.y };
      });
      const start = Math.floor(linkPhase(node.id)*points.length);
      const near = node.depth > 0.25;
      ctx.strokeStyle = node.color;
      ctx.lineWidth = near ? 0.95 : 0.7;
      ctx.globalAlpha = fade*(near ? 0.46 : 0.24);
      ctx.beginPath();
      for (let j=0; j<points.length; j++) {
        const a = points[(start+j)%points.length];
        const b = points[(start+j+1)%points.length];
        const part = j%3 === 0 ? 0.34 : 0.83;
        ctx.moveTo(a.x,a.y);
        ctx.lineTo(a.x+(b.x-a.x)*part,a.y+(b.y-a.y)*part);
      }
      ctx.stroke();
      ctx.globalAlpha = fade*(near ? 0.84 : 0.59);
      for (let j=0; j<points.length; j+=2) {
        const q = points[(start+j)%points.length];
        this.star(ctx,q.x,q.y,near ? 0.95 : 0.66,node.color);
      }
    }
    ctx.restore();
  }

  drawWorld(ctx, node, time, index) {
    const { x, y, r, color } = node;
    if (x < -3*r || x > this.w + 3*r || y < -3*r || y > this.h + 3*r) return;
    const opacity = node.fade*(node.dim ? 0.13 : 1);
    const turn = time * 0.022 + index * 1.73 + this.yaw;
    const tilt = this.pitch - 0.33;
    if (this.dust && this.worlds.length <= 8) {
      ctx.save();
      ctx.translate(x,y);
      for (let i=0; i<3; i++) {
        ctx.rotate(Math.PI/3 + turn*0.45);
        const angle = time*(0.75 + i*0.13) + i*2.4;
        ctx.globalAlpha = opacity*0.46;
        ctx.strokeStyle = i === 1 ? '#8feeff' : color;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.ellipse(0,0,r*1.78,r*0.52,0,0,TURN);
        ctx.stroke();
        ctx.globalAlpha = opacity;
        this.star(ctx, Math.cos(angle)*r*1.78, Math.sin(angle)*r*0.52, 1.7, '#fff2c7');
      }
      ctx.restore();
    }
    const count = this.worlds.length > 8 ? 24 : 72;
    const random = skyRandom(9707+index*22);
    const web = new Path2D();
    const points = [];
    for (let i = 0; i < count; i++) {
      const [a, b, c] = spherePoint(i, count, r * (0.65 + 0.95*random()**0.8), turn);
      const u = x + a, v = y + b*Math.cos(tilt)-c*Math.sin(tilt);
      ctx.globalAlpha = opacity*(0.59+0.14*c/r);
      if (i%9 === 0) this.star(ctx,u,v,0.78+random()*0.85,color);
      else {
        ctx.fillStyle = '#ffecd5';
        ctx.beginPath(); ctx.arc(u,v,0.44+0.6*random(),0,TURN); ctx.fill();
      }
      if (this.dust) {
        for (const q of points.slice(-9)) {
          if ((q.u-u)**2 + (q.v-v)**2 < r*r*1.1) {
            web.moveTo(q.u,q.v); web.lineTo(u,v);
          }
        }
        points.push({u,v});
        if (i%3===0) { web.moveTo(x,y); web.lineTo(u,v); }
      }
    }
    ctx.strokeStyle = color;
    ctx.globalAlpha = opacity*0.27;
    ctx.lineWidth = 0.55;
    ctx.stroke(web);
    ctx.globalAlpha = 1;
  }

  drawSignal(ctx, edge, time, index) {
    if (!this.motion) return;
    const { phase, link, flashes } = edge;
    let fresh = false;
    for (const flash of flashes) {
      const age = time - flash.start;
      if (age < 0 || age >= flash.duration + 0.85) continue;
      fresh = true;
      this.drawParticle(ctx, edge, Math.min(1, age / flash.duration), flash.color,
        Math.min(1, (flash.duration+0.85-age)/0.85), age-flash.duration);
    }
    if (fresh || !this.flow) return;
    // Stagger a bounded number of direction markers, even on large maps.
    // New activity always gets priority over the looping connection guides.
    const groups = Math.ceil(this.trails.length/40);
    const cycle = time/4.4 + phase;
    if (Math.floor(cycle)%groups !== index%groups) return;
    const t = (cycle%1)*(this.selected || this.trails.length < 4 ? 1.1 : 2);
    if (t > 1) return;
    this.drawParticle(ctx, edge, t, link.failed ? '#ff8679' : edge.b.color,
      Math.min(0.95, 7*t, 7*(1-t)));
  }

  drawParticle(ctx, { a, b, path, length, bridge }, t, color, alpha, arrival = null) {
    const fresh = arrival !== null;
    if (length < 4) return;
    const { x, y } = along(path,t);
    const tail = Math.max(0, t-Math.min(0.39, 65/length));
    ctx.globalAlpha = alpha;
    if (tail < t) {
      const { x:tx, y:ty } = along(path,tail);
      const fade = ctx.createLinearGradient(tx,ty,x,y);
      fade.addColorStop(0,color+'00');
      fade.addColorStop(0.76,color);
      fade.addColorStop(1,'#ffffff');
      ctx.strokeStyle = fade;
      ctx.lineWidth = fresh ? 3.2 : 1.9;
      ctx.beginPath();
      ctx.moveTo(tx,ty);
      for (let i=Math.floor(tail*(path.length-1))+1; i<t*(path.length-1); i++) {
        ctx.lineTo(path[i].x,path[i].y);
      }
      ctx.lineTo(x,y);
      ctx.stroke();
    }
    this.star(ctx,x,y,fresh ? 5.1 : 3.3,color);
    if (bridge || fresh) {
      // Synchronized light on the two ends of this connection only.
      const energy = Math.sin(t*Math.PI)**6;
      for (const p of [a,b]) {
        this.glow(ctx,p.x,p.y,Math.max(22,p.r*1.65),color,energy*(fresh ? 0.95 : 0.46));
      }
    }
    if (fresh && arrival > 0) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.7;
      ctx.beginPath();
      ctx.arc(b.x,b.y,b.r + 19*arrival,0,TURN);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  drawJump(ctx, time) {
    const move = this.jump;
    if (!move || !this.motion) return;
    const { before, from, progress } = move;
    const anchor = this.nodes.get(move.anchor);
    if (!anchor || !this.shown.has(anchor)) return;
    // A short exposure of the same camera move. Zooming out reverses
    // the streaks, panning alone produces no radial burst.
    const previous = cameraAt(move, time-0.055);
    const scale = this.zoom/from.zoom;
    const blur = (this.zoom-previous.zoom)/from.zoom;
    const alpha = Math.min(1, Math.abs(blur)*9)*Math.sin(progress*Math.PI);
    ctx.save();
    ctx.translate(anchor.x,anchor.y);
    const source = before.get(move.anchor);
    for (const [id,p] of before) {
      if (this.shown.has(this.nodes.get(id))) continue;
      const dx = p.x-source.x, dy = p.y-source.y;
      ctx.globalAlpha = (1-progress)**2*0.8;
      this.star(ctx,dx*scale,dy*scale,Math.min(p.r*0.46,4)*scale,p.color);
      if (!alpha) continue;
      ctx.strokeStyle = p.color;
      ctx.globalAlpha = alpha*0.86;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(dx*(scale-blur),dy*(scale-blur));
      ctx.lineTo(dx*scale,dy*scale);
      ctx.stroke();
    }
    if (alpha > 0) {
      const random = skyRandom(451);
      const span = Math.min(this.w,this.h)*0.48;
      ctx.strokeStyle = source.color;
      for (let i=0; i<180; i++) {
        const angle = random()*TURN;
        const radius = span*(0.09+random()**2);
        const x = radius*Math.cos(angle), y = radius*Math.sin(angle);
        ctx.globalAlpha = alpha*(0.14+random()*0.55);
        ctx.lineWidth = 0.4+random()*0.8;
        ctx.beginPath();
        ctx.moveTo(x*(scale-blur),y*(scale-blur));
        ctx.lineTo(x*scale,y*scale);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  animate() {
    this.win.cancelAnimationFrame(this.frame);
    this.pause.textContent = this.motion ? 'Pause motion' : 'Play motion';
    this.legend.hidden = !this.motion;
    this.guide.hidden = !this.flow;
    if (this.destroyed || !this.w || !this.h || !this.worlds || !this.shown.size) return;
    const ctx = this.overlay.getContext('2d');
    const playing = this.motion && this.visible && !this.root.ownerDocument.hidden;
    const tick = (now, redraw = false) => {
      if (redraw || this.jump || this.lastFrame == null || now - this.lastFrame >= 50) {
        if (playing && this.lastFrame != null) this.elapsed += Math.min(0.1, Math.max(0, now - this.lastFrame) / 1000);
        this.lastFrame = playing ? now : null;
        if (this.jump) this.drawScene();
        ctx.clearRect(0, 0, this.w, this.h);
        ctx.globalCompositeOperation = 'lighter';
        this.worlds.forEach((node, i) => this.drawWorld(ctx, node, this.elapsed, i));
        this.trails.forEach((edge, i) => this.drawSignal(ctx, edge, this.elapsed, i));
        this.drawJump(ctx, this.elapsed);
      }
      if (playing) this.frame = this.win.requestAnimationFrame(tick);
    };
    tick(this.win.performance.now(), true);
  }
}

class BoardSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl)
      .setName('HoloCore program')
      .setDesc('HoloCore Setup fills this in. Change it only if you moved HoloCore. The plugin runs “<program> board” to read your projects, sessions, and memories.')
      .addText((text) => text
        .setPlaceholder('C:\\Users\\you\\AppData\\Local\\Programs\\HoloCore\\holocore.exe')
        .setValue((this.plugin.settings.command || []).join(' '))
        .onChange(async (value) => {
          const trimmed = value.trim();
          const current = this.plugin.settings.command || [];
          if (trimmed !== current.join(' ')) this.plugin.settings.command = trimmed ? [trimmed] : [];
          await this.plugin.saveSettings();
        }));
  }
}

module.exports = class HoloCoreBoardPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    addIcon(ICON, '<g fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round">'
      + '<rect x="6" y="14" width="22" height="22" rx="5"/><rect x="39" y="14" width="22" height="22" rx="5"/>'
      + '<rect x="39" y="62" width="22" height="22" rx="5"/><rect x="72" y="38" width="22" height="22" rx="5"/>'
      + '<path d="M28 25h11M50 36v26M61 25c8 0 6 24 11 24M61 73c8 0 6-24 11-24"/></g>');
    this.registerView(VIEW_TYPE, (leaf) => new BoardView(leaf, this));
    this.addRibbonIcon(ICON, 'Open HoloCore board', () => this.activateView());
    this.addCommand({ id: 'open-board', name: 'Open board', callback: () => this.activateView() });
    this.addCommand({ id: 'open-3d-map', name: 'Open 3D map', callback: () => this.activateView('map') });
    this.addSettingTab(new BoardSettingTab(this.app, this));
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async activateView(mode) {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf('tab');
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    await workspace.revealLeaf(leaf);
    if (mode && leaf.view instanceof BoardView) await leaf.view.switchMode(mode);
  }
};
