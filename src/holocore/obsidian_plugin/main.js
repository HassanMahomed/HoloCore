/* HoloCore Board for Obsidian. Plain CommonJS, no build step.
 * Reads HoloCore data only by running `holocore board`; it never opens the database itself. */
'use strict';
const { Plugin, ItemView, PluginSettingTab, Setting, Notice, addIcon } = require('obsidian');
const { execFile, spawn } = require('child_process');

const VIEW_TYPE = 'holocore-board';
const ICON = 'holocore-board';
const DEFAULTS = { command: [], days: 7, project: '', hideNoise: true, view: 'map', motion: null, live: true };
const PERIODS = [[1, 'Last 24 hours'], [7, 'Last 7 days'], [30, 'Last 30 days'], [0, 'All time']];
const COLUMNS = [
  { key: 'projects', title: 'Projects', empty: 'No projects in this period' },
  { key: 'sessions', title: 'AI sessions', empty: 'No AI sessions recorded in this period' },
  { key: 'memories', title: 'Memories', empty: 'No memories linked to these sessions' },
  { key: 'files', title: 'Files touched', empty: 'No file activity recorded' },
];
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
    for (const choice of data.project_choices || []) {
      const option = select.createEl('option', { text: choice.name, value: choice.id });
      if (choice.id === this.plugin.settings.project) option.selected = true;
    }

    this.links = data.links || [];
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
        motion: this.plugin.settings.motion,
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

    const ordered = this.order(data);
    COLUMNS.forEach((column, index) => {
      const items = ordered[column.key];
      const element = this.board.createDiv({ cls: `hcb-column hcb-column-${index}` });
      const head = element.createDiv({ cls: 'hcb-column-head' });
      head.createSpan({ text: column.title });
      head.createSpan({ cls: 'hcb-count', text: String(items.length) });
      if (!items.length) element.createDiv({ cls: 'hcb-empty', text: column.empty });
      for (const item of items) this.cards.set(item.id, this[`${column.key}Card`](element, item));
    });

    if (previous) this.scroller.scrollTo(left, top);
    window.requestAnimationFrame(() => { this.drawLinks(); this.applySelection(); });
  }

  /* Order cards so lines run mostly straight: sessions follow their project, memories and files their session. */
  order(data) {
    const projectIndex = new Map(data.projects.map((item, index) => [item.project, index]));
    const sessions = [...data.sessions].sort((a, b) =>
      (projectIndex.get(a.project) - projectIndex.get(b.project)) || (Date.parse(b.updated_at) - Date.parse(a.updated_at)));
    const rank = new Map();
    data.projects.forEach((item, index) => rank.set(item.id, index * 1000));
    sessions.forEach((item, index) => rank.set(item.id, projectIndex.get(item.project) * 1000 + index + 1));
    const firstSource = new Map();
    for (const link of data.links) if (!firstSource.has(link.target)) firstSource.set(link.target, rank.get(link.source) ?? 1e9);
    const byRank = (items) => [...items].sort((a, b) => (firstSource.get(a.id) ?? 1e9) - (firstSource.get(b.id) ?? 1e9));
    return { projects: data.projects, sessions, memories: byRank(data.memories), files: byRank(data.files) };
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
    const card = this.card(column, item, 'hcb-project');
    card.createDiv({ cls: 'hcb-card-title', text: item.name });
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
    const card = this.card(column, item, 'hcb-file');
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

function offsetPoint(center, delta) {
  return center.map((v, axis) => v + delta[axis]);
}

class ActivityMap {
  constructor(parent, data, actions) {
    this.actions = actions;
    this.root = mapElement(parent, 'div', 'root');
    this.win = parent.ownerDocument.defaultView;
    this.motion = actions.motion ?? !this.win.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.load(data);
    this.buildView(parent);
  }

  load(data, previous) {
    const oldLinks = new Map((previous?.links || []).map(link => [JSON.stringify([link.source, link.target]), link]));
    this.hasEvents = data.files.some(item => item.reads != null);
    this.nodes = new Map();
    for (const type of Object.keys(MAP_TYPES)) {
      for (const item of data[type]) {
        const title = mapTitle(type, item);
        this.nodes.set(item.id, { ...MAP_TYPES[type], type, item, id: item.id, title, neighbors: new Set(), activity: new Map(),
          search: [title, item.path, item.project, item.kind, item.model, item.status,
            type === 'files' ? fileSummary(item) : ''].join(' ').toLowerCase() });
      }
    }
    this.edges = [];
    for (const link of data.links) {
      const a = this.nodes.get(link.source);
      const b = this.nodes.get(link.target);
      if (!a || !b || a.neighbors.has(b)) continue;
      a.neighbors.add(b);
      b.neighbors.add(a);
      if (b.type === 'files' && link.reads != null) {
        a.activity.set(b, link);
        b.activity.set(a, link);
      }
      const old = oldLinks.get(JSON.stringify([link.source, link.target]));
      const changed = previous && (!old || link.latest !== old.latest);
      this.edges.push({ a, b, link, changed });
    }
  }

  update(data, previous) {
    const { yaw, pitch, zoom, panX, panY, filter, eventFilter } = this;
    const query = this.input.value, scroll = this.list.scrollTop, start = this.input.selectionStart;
    const end = this.input.selectionEnd;
    const selected = this.selected?.id;
    this.load(data, previous);
    this.changedAt = this.elapsed;
    this.focus(selected);
    Object.assign(this, { yaw, pitch, zoom, panX, panY, filter, eventFilter: this.hasEvents ? eventFilter : '' });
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
    this.tip = mapElement(this.stage, 'div', 'tip');
    this.tip.hidden = true;
    const controls = mapElement(this.stage, 'div', 'controls');
    mapButton(controls, '−', () => this.zoomBy(0.8)).title = 'Zoom out';
    mapButton(controls, '+', () => this.zoomBy(1.25)).title = 'Zoom in';
    mapButton(controls, 'Reset view', () => this.resetCamera());
    this.pause = mapButton(controls, '', () => {
      this.motion = !this.motion;
      this.actions.setMotion(this.motion);
      this.animate();
    });
    this.pause.title = 'Toggle network animation';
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

  focus(id) {
    const node = this.nodes.get(id);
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
      const kind = mapElement(this.detail, 'div', 'eyebrow', node.item.kind || node.name);
      kind.style.color = node.color;
      mapElement(this.detail, 'div', 'name', node.title);
      const item = node.item;
      const meta = {
        projects: [item.root, plural(item.sessions, 'session') + ' shown'],
        sessions: [item.project, item.status, item.model, ago(item.updated_at), plural(item.actions, 'action')],
        memories: [item.project, ago(item.created_at)],
        files: [item.path, fileSummary(item), ago(item.latest)],
      };
      const description = meta[node.type].filter(Boolean).join(' · ');
      mapElement(this.detail, 'div', 'meta', description);
      if (node.type === 'files' && item.path) {
        mapButton(this.detail, 'Open file', () => this.actions.open(item.path));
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
    this.resetCamera();
  }

  layout() {
    const center = this.selected;
    const origin = [0, 0, 0];
    this.shown = new Set();
    const place = (node, pos) => {
      if (this.shown.has(node)) return;
      node.xyz = pos;
      this.shown.add(node);
    };
    if (center) {
      place(center, origin);
      const adjacent = [...center.neighbors];
      adjacent.forEach((node, i) => place(node, spherePoint(i, adjacent.length, 0.77, 0.35)));
    } else {
      const projects = [...this.nodes.values()].filter(n => n.type === 'projects');
      const spread = projects.length === 1 ? 0.61 : Math.min(0.34, 0.6 / Math.sqrt(projects.length));
      projects.forEach((project, i) => {
        const angle = i * TURN / projects.length + 0.27;
        const hub = projects.length === 1 ? origin : projects.length <= 5
          ? [Math.cos(angle) * 0.55, Math.sin(angle) * 0.55, 0.1 * Math.cos(angle)]
          : spherePoint(i, projects.length, 0.73);
        place(project, hub);
        const branch = [...project.neighbors];
        branch.forEach((child, j) => {
          const theta = angle + (j + 0.5) * TURN / branch.length;
          const vector = branch.length > 9 ? spherePoint(j, branch.length, spread, i + 0.6)
            : [spread * Math.cos(theta), spread * Math.sin(theta), spread * Math.sin(2 * theta + i) * 0.64];
          place(child, offsetPoint(hub, vector));
          if (child.type !== 'sessions') return;
          const leaves = [...child.neighbors].filter(n => n.type !== 'projects');
          leaves.forEach((leaf, k) => {
            const azimuth = Math.atan2(vector[1], vector[0]) + ((k + 0.5) / leaves.length - 0.5) * 3.8;
            const distance = spread * (leaves.length > 5 && k % 2 ? 0.30 : 0.48);
            place(leaf, offsetPoint(child.xyz, [distance * Math.cos(azimuth),
              distance * Math.sin(azimuth), distance * Math.sin(k * 2 + j)]));
          });
        });
      });
    }
    this.connections = this.edges.filter(edge => this.shown.has(edge.a) && this.shown.has(edge.b));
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

  resetCamera() {
    this.zoom = 1;
    this.panX = this.panY = 0;
    this.yaw = -0.18;
    this.pitch = 0.13;
    this.requestDraw();
  }

  zoomBy(factor) {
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
    const ctx = this.canvas.getContext('2d');
    ctx.clearRect(0, 0, this.w, this.h);
    this.unit = Math.min(this.w * 0.45, this.h * 0.42) * this.zoom;
    this.targets = [];
    this.trails = [];
    this.worlds = [];
    this.overlay.getContext('2d').clearRect(0, 0, this.w, this.h);
    if (!this.shown.size) {
      this.animate();
      return;
    }
    this.drawShell(ctx);
    const nodes = [...this.shown];
    for (const node of nodes) {
      Object.assign(node, this.project(node.xyz));
      node.r = (node === this.selected ? 21 : node.radius) * node.scale * Math.sqrt(this.zoom);
      node.dim = this.matches && !this.matches.has(node) && node !== this.selected;
      if (node === this.selected || node.type === 'projects') {
        const size = node === this.selected ? 0.21 : 0.105;
        node.r = Math.max(12, Math.min(72, this.unit * size * node.scale));
        this.worlds.push(node);
      }
    }
    for (const { a, b, link, changed } of this.connections) {
      const dim = this.eventFilter ? !link[this.eventFilter] || (!this.matches.has(a) && !this.matches.has(b))
        : this.matches && !this.matches.has(a) && !this.matches.has(b);
      const gradient = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
      gradient.addColorStop(0, a.color);
      gradient.addColorStop(1, link.failed ? '#ff8679' : b.color);
      ctx.strokeStyle = gradient;
      ctx.globalAlpha = dim ? 0.055 : this.selected ? 0.85 : 0.62;
      ctx.lineWidth = link.edits ? 1.65 : a.type === 'projects' ? 1.1 : 0.85;
      if (link.reads && !link.edits) ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (!dim) this.trails.push({ a, b, changed, failed: link.failed });
    }
    nodes.sort((a, b) => a.depth - b.depth);
    for (const node of nodes) this.drawNode(ctx, node);
    ctx.globalAlpha = 1;
    this.targets.reverse();
    this.labelNodes(ctx, nodes);
    this.animate();
  }

  drawShell(ctx) {
    // Seed the same sky on every redraw. Distant stars move less than the data.
    let seed = 1759;
    const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
    const count = Math.min(4200, Math.floor(this.w * this.h / 285));
    for (let i = 0; i < count; i++) {
      const depth = random();
      const x = ((random() + (this.panX + this.yaw * 45) * depth / this.w) % 1 + 1) % 1 * this.w;
      const y = ((random() + (this.panY + this.pitch * 45) * depth / this.h) % 1 + 1) % 1 * this.h;
      const radius = 0.5 + 1.6 * depth ** 6;
      ctx.globalAlpha = 0.12 + 0.55 * random();
      ctx.fillStyle = i % 9 ? '#c0dafa' : '#ffe1b2';
      ctx.fillRect(x, y, radius, radius);
    }
    ctx.globalAlpha = 1;
  }

  star(ctx, x, y, radius, color) {
    ctx.save();
    ctx.translate(x, y);
    const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, radius * 3.8);
    halo.addColorStop(0, '#ffffff');
    halo.addColorStop(0.06, color);
    halo.addColorStop(0.17, color + '85');
    halo.addColorStop(0.42, color + '29');
    halo.addColorStop(1, color + '00');
    ctx.fillStyle = halo;
    ctx.fillRect(-4*radius, -4*radius, 8*radius, 8*radius);
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const angle = i * TURN / 8;
      const length = radius * (i % 2 ? 0.24 : i % 4 ? 1.75 : 1.25);
      ctx.lineTo(Math.cos(angle) * length, Math.sin(angle) * length);
    }
    ctx.fill();
    ctx.beginPath();
    ctx.arc(0, 0, radius * 0.37, 0, TURN);
    ctx.fillStyle = '#fffefa';
    ctx.fill();
    ctx.restore();
  }

  drawNode(ctx, node) {
    const { x, y, color, r } = node;
    const hub = node.type === 'projects' || node === this.selected;
    ctx.globalAlpha = node.dim ? 0.15 : Math.min(1, node.scale);
    if (!hub) this.star(ctx, x, y, r, color);
    const size = Math.max(9, r);
    this.targets.push({ node, left: x - size, right: x + size, top: y - size, bottom: y + size });
  }

  labelNodes(ctx, nodes) {
    const priority = node => node === this.selected ? 20 : node.type === 'projects' ? 10 : node.depth;
    nodes.sort((a, b) => priority(b) - priority(a));
    const occupied = [...this.targets, { left: 0, top: 0, right: this.w * 0.69, bottom: 84 }];
    ctx.textBaseline = 'middle';
    for (const node of nodes) {
      if (node.dim || node.x < 0 || node.x > this.w || node.y < 0 || node.y > this.h) continue;
      const hub = node === this.selected || node.type === 'projects';
      ctx.font = (hub ? '600 14px' : '500 12px') + ' "Segoe UI", sans-serif';
      const max = Math.min(this.w * 0.42, hub ? 220 : 157);
      let label = node.title;
      if (ctx.measureText(label).width > max) {
        label = label.slice(0, 40);
        while (label.length && ctx.measureText(label + '…').width > max) label = label.slice(0, -1);
        label += '…';
      }
      const width = ctx.measureText(label).width + 14;
      const gap = node.r * (hub ? 1.15 : 1) + 6;
      const { x, y } = node;
      for (const [left, top] of [[x - width/2, y + gap], [x - width/2, y - gap - 22],
        [x + gap, y - 11], [x - gap - width, y - 11]]) {
        const right = left + width, bottom = top + 22;
        if (left < 4 || right > this.w - 4 || top < 4 || bottom > this.h - 55) continue;
        if (occupied.some(box => box.node !== node && left < box.right + 2 && right > box.left - 2
          && top < box.bottom + 2 && bottom > box.top - 2 && (!hub || !box.node || box.label))) continue;
        ctx.fillStyle = '#060e1dca';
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

  drawWorld(ctx, node, time, index) {
    const { x, y, r, color } = node;
    if (x < -3*r || x > this.w + 3*r || y < -3*r || y > this.h + 3*r) return;
    const opacity = node.dim ? 0.17 : 1;
    // A sparse rotating cluster gives the project depth without inventing links.
    const turn = time * 0.036 + index * 1.73 + this.yaw;
    const tilt = this.pitch - 0.33;
    const count = this.worlds.length > 8 ? 38 : 98;
    ctx.fillStyle = color;
    for (let i = 0; i < count; i++) {
      const [a, b, c] = spherePoint(i, count, r * (0.68 + 0.32 * Math.sin(i * 43) ** 2), turn);
      const y1 = b * Math.cos(tilt) - c * Math.sin(tilt);
      const size = 0.8 + 1.5 * (0.5 + 0.5 * Math.cos(i * 7 + time * 0.65)) ** 3;
      ctx.globalAlpha = opacity * (0.45 + 0.3 * c / r);
      ctx.fillRect(x + a, y + y1, size, size);
    }
    ctx.globalAlpha = opacity;
    this.star(ctx, x, y, r * 0.53, color);
    ctx.globalAlpha = 1;
  }

  drawSignal(ctx, edge, time) {
    if (!edge.changed || !this.motion) return;
    const t = (time - this.changedAt) / 2.8;
    if (t < 0 || t >= 1) return;
    const { a, b } = edge;
    ctx.globalAlpha = Math.sin(Math.PI * t);
    this.star(ctx, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, 5, edge.failed ? '#ff8679' : b.color);
    ctx.globalAlpha = 1;
  }

  animate() {
    this.win.cancelAnimationFrame(this.frame);
    this.pause.textContent = this.motion ? 'Pause motion' : 'Play motion';
    if (this.destroyed || !this.w || !this.h || !this.worlds || !this.shown.size) return;
    const ctx = this.overlay.getContext('2d');
    const playing = this.motion && this.visible && !this.root.ownerDocument.hidden;
    const tick = (now, redraw = false) => {
      if (redraw || this.lastFrame == null || now - this.lastFrame >= 50) {
        if (playing && this.lastFrame != null) this.elapsed += Math.min(0.1, Math.max(0, now - this.lastFrame) / 1000);
        this.lastFrame = playing ? now : null;
        ctx.clearRect(0, 0, this.w, this.h);
        ctx.globalCompositeOperation = 'source-over';

        ctx.globalCompositeOperation = 'lighter';
        this.worlds.forEach((node, i) => this.drawWorld(ctx, node, this.elapsed, i));
        for (const edge of this.trails) this.drawSignal(ctx, edge, this.elapsed);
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
