/* HoloCore Board for Obsidian. Plain CommonJS, no build step.
 * Reads HoloCore data only by running `holocore board`; it never opens the database itself. */
'use strict';
const { Plugin, ItemView, PluginSettingTab, Setting, Notice, addIcon } = require('obsidian');
const { execFile, spawn } = require('child_process');

const VIEW_TYPE = 'holocore-board';
const ICON = 'holocore-board';
const DEFAULTS = { command: [], days: 7, project: '', hideNoise: true, view: 'map', motion: null, live: true, flow: true, names: 'auto', look: {} };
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

// How recently an AI session worked in a project sets how brightly its sun burns.
const TEMPERATURES = [
  { days: 1, label: 'Today', glow: 1 },
  { days: 7, label: 'This week', glow: 0.85 },
  { days: 30, label: 'This month', glow: 0.7 },
  { days: Infinity, label: 'Earlier', glow: 0.55 },
  { days: null, label: 'No sessions yet', glow: 0.4 },
];

function hashUnit(text) {
  let h = 2166136261;
  for (const c of String(text)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  // Mix the bits so names that differ only at the end still land far apart.
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function temperatureOf(item, now = Date.now()) {
  const stamp = Date.parse(item?.last_activity || '');
  if (!Number.isFinite(stamp)) return TEMPERATURES.at(-1);
  const days = (now - stamp) / 86400000;
  return TEMPERATURES.find(t => t.days != null && days < t.days);
}

function hslHex([h, s, l]) {
  s /= 100; l /= 100;
  const f = n => {
    const k = (n + h / 30) % 12;
    const v = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * v).toString(16).padStart(2, '0');
  };
  return '#' + f(0) + f(8) + f(4);
}

// Universes take their colour from one smooth gradient across the orb, so neighbours share
// related shades rather than clashing: amber on one side through coral, violet and blue to teal.
const GRADIENT = ['#ffc978', '#f2a6bd', '#b08cff', '#6fb4ff', '#3fe6d8'];
function mixHex(a, b, t) {
  const pa = [1, 3, 5].map(i => parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map(i => parseInt(b.slice(i, i + 2), 16));
  return '#' + pa.map((n, k) => Math.round(n + (pb[k] - n)*t).toString(16).padStart(2, '0')).join('');
}
function gradientColor(t) {
  const at = Math.max(0, Math.min(1, t))*(GRADIENT.length - 1);
  const i = Math.min(GRADIENT.length - 2, Math.floor(at));
  return mixHex(GRADIENT[i], GRADIENT[i + 1], at - i);
}

// HoloCore itself: the Home every project is registered in, at the centre of the map.
const CORE = 'core:holocore';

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
        look: this.plugin.settings.look,
        setLook: look => {
          this.plugin.settings.look = look;
          this.plugin.saveSettings();
        },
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
  agents: { name: 'AI tool', color: '#f4f1ff', radius: 12 },
};

// The AI tools are what connect one project's universe to another: each one links to every
// session it ran, wherever that session worked.
function withAgents(data) {
  const used = [...new Set(data.sessions.map(item => item.agent).filter(Boolean))].sort();
  return {
    agents: used.map(agent => ({ id: 'agent:' + agent, agent, name: AGENTS[agent] || agent })),
    links: data.sessions.filter(item => item.agent).map(item =>
      ({ source: 'agent:' + item.agent, target: item.id, latest: item.updated_at })),
  };
}
const TURN = 2 * Math.PI;
// The two layers of a project's universe, as fractions of its cluster's size: files and folders
// round the sun, and beneath it a disc of AI sessions, chats and memories. Screen-down is +y.
const REGIONS = {
  files: { radius: 1.25 },
  chats: { drop: 1.45, radius: 0.5 },
};
const ORBIT_SPEED = 0.01;  // Radians a second that each universe turns about its sun.
const SPIN = 0.008;  // Radians a second that the whole view turns on its own.
const PITCH = 0.95;  // How far the view tilts, so the chat layer never lines up behind the files.

// The folder a file is grouped under: its first two folder levels inside the project.
function folderOf(item) {
  const path = String(item.uri || item.label || '');
  if (/^([a-z]:[\\/]|[\\/])/i.test(path)) return 'Outside the project';
  const parts = path.split(/[\\/]/).filter(Boolean).slice(0, -1);
  return parts.length ? parts.slice(0, 2).join('/') : 'Project root';
}
const MAX_ZOOM = 16;
// Star types as in a real sky, from the most massive to the least: colour and relative size.
const STARS = [
  [0.76, '#5f8dff', 1.25], [0.62, '#9dbdff', 1.08], [0.51, '#f1efff', 0.95], [0.35, '#ffd76a', 0.88], [0.15, '#ffa84a', 0.78], [0, '#ff7f50', 0.6],
];

// What kind of star a project is. More files make a heavier, hotter, bluer star, as mass does for
// real ones. A tiny project is a white dwarf, a big one no AI has worked in may be an old giant, and
// one that several AI tools share is a double star. The project worked on last is live: a pulsar,
// its beams sweeping round.
function starOf(home, weight, files, tools, latest) {
  const chance = hashUnit(home.id + ':star'), class_ = 0.62*weight + 0.38*chance;
  let [, color, grow] = STARS.find(([from]) => class_ >= from);
  let type = 'star';
  if (files <= 7) { type = 'dwarf'; color = '#dfeaff'; grow = 0.5; }
  else if (!tools && weight > 0.35 && chance < 0.2) { type = 'giant'; color = '#ff9a5a'; grow = 1.4; }
  if (tools > 1) type = 'double';
  return { type, color, grow, live: latest };
}

// Each kind of file is its own kind of object: code is a satellite, a document a moon, a picture or
// recording a comet, and data or settings an asteroid.
function objectOf(item) {
  const extension = String(item.label || item.uri || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
  if (/^(md|txt|pdf|docx?|pptx?|rtf|rst|html?|ipynb)$/.test(extension)) return 'moon';
  if (/^(png|jpe?g|gif|svg|webp|ico|bmp|mp4|mov|webm|mp3|wav|ai|psd|fig|dwg|dxf|glb|blend|ttf|otf|woff2?)$/.test(extension)) return 'comet';
  if (/^(jsx?|tsx?|[cm]js|[cm]ts|py|css|scss|less|vue|svelte|sh|ps1|bat|cmd|sql|rs|go|java|cs|cpp|c|h|hpp|php|rb|swift|kt|dart|lua|r)$/.test(extension)) return 'satellite';
  return 'asteroid';
}
// What the View panel can hide, and what it can adjust: each slider's range around 1, its default.
const LAYERS = {
  satellites: 'Satellites (code)', moons: 'Moons (documents)', comets: 'Comets (images, media)', asteroids: 'Asteroids (data)',
  planets: 'Planets (folders)', orbits: 'Orbit lines', agents: 'AI motherships', sessions: 'Chat ships',
  memories: 'Memory crystals', links: 'Link lines', wormholes: 'Wormholes', clouds: 'Gas and dust',
};
const DIALS = {
  light: ['Brightness', 0.4, 1.8], glow: ['Glow', 0, 2.5], size: ['Object size', 0.5, 1.8], speed: ['Speed', 0, 4], space: ['Spacing', 0.7, 2],
};
function lookOf(saved) {
  const look = { hide: {} };
  for (const key of Object.keys(LAYERS)) if (saved?.hide?.[key] === true) look.hide[key] = true;
  for (const [key, [, low, high]] of Object.entries(DIALS)) {
    const value = Number(saved?.[key] ?? 1);
    look[key] = Number.isFinite(value) ? Math.max(low, Math.min(high, value)) : 1;
  }
  return look;
}
const PLANETS = 8;  // The most folders shown as planets; the smaller ones share an asteroid belt.

// A circle in space: its two axes, tilted off the level by two small angles.
function orbitPlane(tiltX, tiltZ) {
  const u = [Math.cos(tiltZ), Math.sin(tiltZ), 0], lean = Math.sin(tiltX);
  return { u, v: [-u[1]*lean, u[0]*lean, Math.cos(tiltX)] };
}
function orbitPoint({ u, v }, radius, angle, center = [0, 0, 0]) {
  const c = radius*Math.cos(angle), s = radius*Math.sin(angle);
  return [center[0] + u[0]*c + v[0]*s, center[1] + u[1]*c + v[1]*s, center[2] + u[2]*c + v[2]*s];
}

// A project as a solar system. Each folder is a planet on its own orbit, small ones near the sun and
// giants further out, and its files are moons in evenly spaced lanes round it. Folders too small to
// be planets share a belt at the edge, a rock for every file. Sizes are fractions of the cluster's.
function solarSystem(home, files) {
  const groups = new Map();
  for (const file of files) {
    const name = folderOf(file.item);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(file);
  }
  const ordered = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const isPlanet = ([, members], i) => ordered.length <= PLANETS || (i < PLANETS && members.length > 2);
  const spin = salt => hashUnit(home.id + salt);
  const tilt = [(spin(':tx') - 0.5)*0.5, (spin(':tz') - 0.5)*0.5];
  const biggest = ordered[0]?.[1].length || 1;
  const folders = ordered.filter(isPlanet).reverse().map(([name, members]) => {
    const h = salt => hashUnit(home.id + name + salt);
    const body = 0.03 + 0.045*Math.sqrt(members.length/biggest);
    const moonPlane = orbitPlane(tilt[0] + (h(':mx') - 0.5)*0.9, tilt[1] + (h(':mz') - 0.5)*0.9);
    members.sort((a, b) => a.id.localeCompare(b.id));
    let lane = 0, placed = 0, reach = body;
    while (placed < members.length) {
      const room = Math.min(members.length - placed, 7 + 6*lane);
      reach = body*(1.75 + 0.5*lane);
      for (let i = 0; i < room; i++) {
        members[placed + i].moon = { plane: moonPlane, radius: reach, phase: h(':m' + lane)*TURN + TURN*i/room, speed: ORBIT_SPEED*4/(1 + 0.45*lane), body };
      }
      placed += room;
      lane++;
    }
    return { name, body, radius: reach, lanes: lane, moonPlane, seed: h(''), files: members, center: [0, 0, 0],
      plane: orbitPlane(tilt[0] + (h(':ox') - 0.5)*0.08, tilt[1] + (h(':oz') - 0.5)*0.08) };
  });
  const inner = 0.42, belt = ordered.filter((entry, i) => !isPlanet(entry, i)).flatMap(([, members]) => members);
  const outer = REGIONS.files.radius - (belt.length ? 0.14 : 0);
  // Room for each planet's moons, squeezed evenly when there are many planets.
  let at = 0;
  folders.forEach((folder, i) => { at += i ? 0.75*(folders[i - 1].radius + folder.radius) + 0.03 : folder.radius*0.6; folder.orbit = at; });
  const squeeze = Math.min(1, (outer - inner - 0.1)/(at || 1));
  folders.forEach((folder, i) => {
    folder.orbit = inner + folder.orbit*squeeze;
    folder.phase = spin(':start')*TURN + i*2.39996323;
    // As with real planets, the further out, the slower.
    folder.speed = ORBIT_SPEED*1.8*(inner/folder.orbit)**1.5;
    for (const member of folder.files) member.moon.folder = folder;
  });
  belt.sort((a, b) => a.id.localeCompare(b.id)).forEach((rock, i) => {
    const h = hashUnit(rock.id + ':belt');
    rock.moon = { plane: orbitPlane(tilt[0] + (h - 0.5)*0.07, tilt[1] + (h*7 % 1 - 0.5)*0.07), radius: REGIONS.files.radius*(0.95 + 0.1*(h*13 % 1)),
      phase: TURN*(i + 0.6*h)/belt.length, speed: ORBIT_SPEED*0.35, body: 0.05, belt: true };
  });
  return folders;
}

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
  if (type === 'agents') return item.name;
  const agent = AGENTS[item.agent] || item.agent || 'Session';
  return agent + ' · ' + (item.title || item.model || ago(item.updated_at) || item.status);
}

// A force graph in miniature: repel, link springs and a centre pull, cooling as it goes.
function settleForces(nodes, springs, R, center) {
  const n = nodes.length;
  if (n < 3) return;
  const repel = 0.0009*R*R*Math.min(1, 60/n), rest = 0.07*R;
  for (let pass = 0; pass < 70; pass++) {
    const heat = 1 - pass/80;
    const push = nodes.map(() => [0, 0, 0]);
    for (let i = 0; i < n; i++) for (let j = i+1; j < n; j++) {
      const a = nodes[i].local, b = nodes[j].local;
      const d = [a[0]-b[0], a[1]-b[1], a[2]-b[2]];
      const gap2 = Math.max(1e-5, d[0]*d[0] + d[1]*d[1] + d[2]*d[2]);
      const f = repel/gap2/Math.sqrt(gap2);
      for (let k = 0; k < 3; k++) { push[i][k] += d[k]*f; push[j][k] -= d[k]*f; }
    }
    const index = new Map(nodes.map((node, i) => [node, i]));
    for (const [a, b, w] of springs) {
      const i = index.get(a), j = index.get(b);
      if (i == null || j == null) continue;
      const d = b.local.map((v, k) => v - a.local[k]);
      const gap = Math.hypot(...d) || 1e-6;
      const f = 0.08*w*(gap - rest)/gap;
      for (let k = 0; k < 3; k++) { push[i][k] += d[k]*f; push[j][k] -= d[k]*f; }
    }
    nodes.forEach((node, i) => {
      for (let k = 0; k < 3; k++) {
        push[i][k] += (center[k] - node.local[k])*0.03 + ((node.folderCenter || center)[k] - node.local[k])*0.02;
        node.local[k] += Math.max(-0.05*R, Math.min(0.05*R, push[i][k]))*heat;
      }
      const out = node.local.map((v, k) => v - center[k]);
      const reach = Math.hypot(...out);
      if (reach > R*1.1) node.local = center.map((c, k) => c + out[k]*R*1.1/reach);
    });
  }
}

function spherePoint(index, count, radius, phase = 0) {
  const depth = 1 - 2 * (index + 0.5) / count;
  const angle = phase + index * 2.39996323;
  const ring = Math.sqrt(1 - depth * depth);
  return [radius * ring * Math.cos(angle), radius * ring * Math.sin(angle), radius * depth];
}

// A camera move is a flight: the point the camera looks at travels through the universe to
// the target while the zoom changes, so the target slides to the centre from wherever it was
// on screen. Long flights pull back a little mid-way and dive in at the end.
function focusCamera(from, to, start) {
  const stops = Math.log2(to.zoom / from.zoom);
  const travel = Math.hypot(...to.target.map((n, i) => n - from.target[i]));
  const duration = Math.min(2.6, 0.8 + 0.3*Math.abs(stops) + 0.8*travel);
  return { from, to, stops, travel, start, duration };
}

function cameraAt(move, time) {
  const t = Math.max(0, Math.min(1, (time-move.start)/move.duration));
  const progress = t*t*t*(t*(6*t-15)+10);
  const { from, to, stops, travel } = move;
  const hop = 1 - 0.38*Math.min(1, travel)*Math.sin(Math.PI*progress);
  return {
    progress,
    zoom: progress === 1 ? to.zoom : from.zoom * 2**(stops*progress) * hop,
    target: progress === 1 ? [...to.target] : from.target.map((n, i) => n + (to.target[i]-n)*progress),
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

// ---------------------------------------------------------------------------------------------
// The galaxy renderer: WebGL2, no libraries. ActivityMap decides where everything is and hands
// over screen-space instances; this class only draws them. Light is kept in linear HDR, so only
// suns, the core and live activity are bright enough to bloom while files stay crisp points.
// ---------------------------------------------------------------------------------------------
const GLSL = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform vec2 u_res;
uniform float u_time;
uniform sampler3D u_noise;
float noise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f*f*(3. - 2.*f);
  return texture(u_noise, (i + f + .5)/32.).r;
}
float fbm(vec3 p) {
  float v = 0., a = .5;
  for (int i = 0; i < 5; i++) { v += a*noise(p); p = p*2.03 + vec3(17.1, 9.2, 5.7); a *= .5; }
  return v;
}
vec4 place(vec2 px, float depth) {
  return vec4(px.x/u_res.x*2. - 1., 1. - px.y/u_res.y*2., clamp(-depth/8., -.99, .99), 1.);
}
`;
// Instanced shapes take their corners from a real per-vertex buffer: with only per-instance data,
// Electron 34 (the Obsidian 1.8.10 installer) lost the graphics context on the first draw.
const CORNER = 'layout(location=4) in vec2 a_corner;\nvec2 corner() { return a_corner; }\n';
const FULLSCREEN = `out vec2 v_uv;
void main() { vec2 c = vec2(gl_VertexID & 1, gl_VertexID >> 1); v_uv = c; gl_Position = vec4(c*2. - 1., 0., 1.); }`;

const SHADERS = {
  // The far sky: a faint galactic band with dust lanes, warm at its heart and teal at its edges.
  sky: [FULLSCREEN, `in vec2 v_uv; out vec4 o;
uniform mat3 u_view; uniform float u_focal;
void main() {
  vec2 p = vec2(v_uv.x, 1. - v_uv.y)*u_res - u_res*.5;
  vec3 dir = normalize(vec3(p, -u_focal))*u_view;
  float h = dot(dir, normalize(vec3(.32, .86, -.4)));
  vec3 warp = dir*2.2 + vec3(0., 0., fbm(dir*1.7)*1.4);
  float gas = fbm(warp), lanes = fbm(dir*vec3(4.2, 7.5, 4.2) + gas);
  float band = exp(-h*h*9.);
  float light = band*smoothstep(.3, .85, gas)*(1. - .85*smoothstep(.46, .66, lanes)*exp(-h*h*30.));
  float heart = smoothstep(.2, 1., dot(dir, normalize(vec3(.7, -.05, .55))));
  vec3 tint = mix(vec3(.05, .2, .27), vec3(.62, .27, .11), heart);
  float haze = pow(fbm(dir*1.3 + 9.), 3.);
  o = vec4(tint*light*.17 + vec3(.006, .027, .036)*haze + vec3(.0009, .0017, .0026), 1.);
}`],

  // Living gas round a universe: domain-warped noise with dark dust lanes cut through it.
  nebula: [`layout(location=0) in vec4 a_at; layout(location=1) in vec4 a_color; layout(location=2) in vec4 a_form;
out vec2 v_p; flat out vec4 v_color; flat out vec4 v_form;
void main() {
  vec2 c = corner(); v_p = c; v_color = a_color; v_form = a_form;
  gl_Position = place(a_at.xy + c*vec2(a_at.w, a_at.w*a_form.y), a_at.z);
}`, `in vec2 v_p; flat in vec4 v_color; flat in vec4 v_form; out vec4 o;
void main() {
  float d = length(v_p);
  if (d > 1.) discard;
  float seed = v_form.x*31., turn = v_form.z + u_time*.012;
  vec3 q = vec3(v_p*1.5, seed);
  q.xy = mat2(cos(turn), sin(turn), -sin(turn), cos(turn))*q.xy;
  float swirl = fbm(q + vec3(0., 0., u_time*.018));
  float gas = fbm(q*1.6 + vec3(swirl*2.4, swirl*1.7, u_time*.012));
  float lanes = fbm(q*2.7 + vec3(4. + gas*1.8));
  float body = pow(1. - d, 1.4)*smoothstep(.3, .74, gas);
  body *= 1. - .82*smoothstep(.45, .63, lanes);
  vec3 cool = mix(v_color.rgb, vec3(.03, .42, .5), .45), warm = mix(v_color.rgb, vec3(1., .36, .1), .4);
  o = vec4(mix(cool, warm, smoothstep(.4, .66, swirl))*body*v_color.a, 0.);
}`],

  // Stars drawn as short segments from last frame's place to this one's, so travel stretches them.
  stars: [`layout(location=0) in vec4 a_dir; layout(location=1) in vec4 a_look;
uniform mat3 u_view, u_view0; uniform vec4 u_cam, u_cam0; uniform vec2 u_pan; uniform float u_focal, u_stretch, u_fade;
out vec2 v_p; out float v_len; flat out vec3 v_color; flat out float v_size;
vec3 at(mat3 view, vec4 cam) {
  float near = a_dir.w;
  vec3 q = view*(a_dir.xyz - cam.xyz*near*.6);
  return vec3(q.xy/max(.02, -q.z)*u_focal*pow(cam.w, near), -q.z);
}
void main() {
  vec3 now = at(u_view, u_cam), was = at(u_view0, u_cam0);
  vec2 trail = (was.xy - now.xy)*u_stretch;
  float len = length(trail);
  if (len > u_res.x*.45) { trail *= u_res.x*.45/len; len = u_res.x*.45; }
  vec2 along = len > .01 ? trail/len : vec2(1., 0.), side = vec2(-along.y, along.x);
  vec2 c = corner();
  float size = a_look.x, pad = size*2.5 + 1.;
  float u = c.x < 0. ? -pad : len + pad;
  v_p = vec2(u, c.y*pad); v_len = len; v_size = size;
  float twinkle = 1. + .28*sin(u_time*(.4 + a_look.z*1.7) + a_look.z*60.);
  vec3 tint = a_look.y < .5 ? mix(vec3(1., .5, .24), vec3(1., .93, .84), a_look.y*2.) : mix(vec3(1., .93, .84), vec3(.42, .72, 1.), a_look.y*2. - 1.);
  v_color = tint*a_look.w*twinkle*u_fade/(1. + len*.035);
  gl_Position = now.z < .06 ? vec4(2., 2., 2., 1.) : vec4(place(u_res*.5 + u_pan*(.1 + a_dir.w) + now.xy + along*u + side*c.y*pad, 0.).xy, .98, 1.);
}`, `in vec2 v_p; in float v_len; flat in vec3 v_color; flat in float v_size; out vec4 o;
void main() {
  float d = length(vec2(v_p.x - clamp(v_p.x, 0., v_len), v_p.y))/v_size;
  float tail = v_len > .5 ? 1. - .85*clamp(v_p.x/v_len, 0., 1.) : 1.;
  o = vec4(v_color*(exp(-d*d*1.6) + .06*exp(-d*.9))*tail, 0.);
}`],

  // The sky behind the scene, bent round HoloCore as light bends round a heavy mass.
  backdrop: [FULLSCREEN, `in vec2 v_uv; out vec4 o;
uniform sampler2D u_tex; uniform vec3 u_mass;
void main() {
  vec2 p = v_uv*u_res, away = p - vec2(u_mass.x, u_res.y - u_mass.y);
  float d = length(away)/max(1., u_mass.z);
  if (u_mass.z > 0. && d < 14.) p -= normalize(away + 1e-4)*u_mass.z*min(3.2/max(d, .3), d*1.6)*smoothstep(14., 5., d);
  o = vec4(texture(u_tex, p/u_res).rgb, 1.);
}`],

  line: [`layout(location=0) in vec4 a_from; layout(location=1) in vec4 a_to; layout(location=2) in vec4 a_c0; layout(location=3) in vec4 a_c1;
out vec2 v_p; out vec4 v_color; flat out vec2 v_form;
void main() {
  vec2 c = corner(), d = a_to.xy - a_from.xy; float len = max(.001, length(d));
  vec2 along = d/len, side = vec2(-along.y, along.x);
  float t = c.x*.5 + .5, half_ = a_from.w*.5 + 1.;
  v_p = vec2(t*len, c.y*half_); v_color = mix(a_c0, a_c1, t); v_form = vec2(a_from.w, a_to.w);
  gl_Position = place(a_from.xy + d*t + side*c.y*half_, mix(a_from.z, a_to.z, t));
}`, `in vec2 v_p; in vec4 v_color; flat in vec2 v_form; out vec4 o;
void main() {
  float w = v_form.x, a = (1. - smoothstep(w*.5 - .35, w*.5 + .75, abs(v_p.y)))*min(1., w + .15);
  if (v_form.y > 0.) a *= 1. - smoothstep(.34, .5, abs(fract((v_p.x - u_time*5.)/v_form.y) - .5)*1.35);
  o = vec4(v_color.rgb*v_color.a*a, 0.);
}`],

  // Points of light, rocks, rings, targeting reticles and beacons.
  sprite: [`layout(location=0) in vec4 a_at; layout(location=1) in vec4 a_color; layout(location=2) in vec4 a_form;
out vec2 v_p; flat out vec4 v_color; flat out vec4 v_form; flat out float v_px;
void main() {
  vec2 c = corner(); v_p = c; v_color = a_color; v_form = a_form; v_px = a_at.w;
  gl_Position = place(a_at.xy + c*a_at.w, a_at.z);
}`, `in vec2 v_p; flat in vec4 v_color; flat in vec4 v_form; flat in float v_px; out vec4 o;
void main() {
  float d = length(v_p), kind = v_form.x, seed = v_form.y, edge = 1.5/v_px, ang = atan(v_p.y, v_p.x);
  if (d > 1.) discard;
  vec3 c = v_color.rgb; float a = v_color.a;
  if (kind < .5) {
    float core = 1. - smoothstep(.26 - edge, .26 + edge, d);
    o = vec4((c*(core + .22*pow(1. - d, 3.)) + core*.5*(1. - smoothstep(0., .22, d)))*a, core*min(1., a)*.75);
  } else if (kind < 1.5) {
    o = vec4(c*a*(1. - smoothstep(0., edge*1.5, abs(d - .9))), 0.);
  } else if (kind < 2.5) {
    float r = .55 + .4*noise(vec3(cos(ang)*1.6, sin(ang)*1.6, seed*30.));
    if (d > r) discard;
    float light = .25 + .9*max(0., dot(normalize(vec3(v_p, .6)), normalize(vec3(-.5, -.6, .5))));
    o = vec4(c*a*light*(.6 + .7*noise(vec3(v_p*3., seed*9.))), a*.8);
  } else if (kind < 3.5) {
    o = vec4(c*a*pow(1. - d, 2.6), 0.);
  } else if (kind < 4.5) {
    float turn = ang + u_time*.35, brackets = smoothstep(.12, .2, abs(sin(turn*2.)));
    float ring = (1. - smoothstep(0., edge*1.6, abs(d - .8)))*brackets;
    float ticks = (1. - smoothstep(.4, .6, abs(fract((ang - u_time*.12)*36./6.28318) - .5)*3.))*step(.88, d)*step(d, .95);
    float cross_ = (1. - smoothstep(0., edge*1.2, min(abs(v_p.x), abs(v_p.y))))*step(.84, d);
    o = vec4(c*a*(ring + .4*ticks + .7*cross_), 0.);
  } else if (kind > 5.5) {
    // A pulsar's two beams, turning.
    float turn = ang - u_time*.55, beam = pow(abs(cos(turn)), 260.) + .25*pow(abs(cos(turn)), 40.);
    o = vec4(c*a*beam*pow(1. - d, 1.5)*smoothstep(.03, .12, d), 0.);
  } else {
    float sweep = pow(max(0., cos(ang - u_time*.9)), 60.) + pow(max(0., cos(ang - u_time*.9 + 3.14159)), 60.);
    float beat = fract(u_time*.28 + seed), wave = (1. - smoothstep(0., .035, abs(d - beat)))*(1. - beat);
    float core = 1. - smoothstep(.12 - edge, .12 + edge, d), hex = cos(floor(.5 + ang/1.0472)*1.0472 - ang)*d;
    float shell = 1. - smoothstep(0., edge*1.5, abs(hex - .3));
    o = vec4((c*(core*2.2 + shell*.8 + sweep*pow(1. - d, 1.6)*.7 + wave*.35 + pow(1. - d, 5.)*.7))*a, core*.8);
  }
}`],

  // Suns, worlds and the HoloCore core. Pass 0 draws solid bodies, pass 1 their light and air.
  body: [`layout(location=0) in vec4 a_at; layout(location=1) in vec4 a_color; layout(location=2) in vec4 a_form; layout(location=3) in vec4 a_light;
uniform float u_pass;
out vec2 v_p; flat out vec4 v_color; flat out vec4 v_form; flat out vec4 v_light; flat out float v_px;
void main() {
  float kind = a_form.y, reach = kind > .5 && kind < 1.5 ? 6.5 : kind < .5 ? 3.4 : 2.4;
  if (u_pass < .5) reach = 1.05;
  vec2 c = corner()*reach; v_p = c; v_color = a_color; v_form = a_form; v_light = a_light; v_px = a_at.w;
  gl_Position = place(a_at.xy + c*a_at.w, a_at.z);
}`, `in vec2 v_p; flat in vec4 v_color; flat in vec4 v_form; flat in vec4 v_light; flat in float v_px; out vec4 o;
uniform float u_pass; uniform vec3 u_axis;
vec3 spin(vec3 n, float a) { float c = cos(a), s = sin(a); return vec3(n.x*c - n.z*s, n.y, n.x*s + n.z*c); }
void sun(float d) {
  float heat = v_color.a, seed = v_form.x*23.; vec3 c = v_color.rgb;
  if (u_pass < .5) {
    if (d > 1.) discard;
    vec3 n = vec3(v_p, sqrt(1. - d*d)), q = spin(n, u_time*.05 + seed);
    float flow = fbm(q*2.6 + vec3(seed) + fbm(q*3.1 - u_time*.03)*1.3), grain = fbm(q*9. + u_time*.05);
    float v = clamp((flow*.72 + grain*.28 - .3)*2.4, 0., 1.);
    vec3 hot = mix(c, vec3(1., .93, .84), .4);
    vec3 col = mix(c*.05, c*.85, smoothstep(.12, .6, v)) + hot*smoothstep(.5, .95, v)*(.5 + 2.2*heat);
    col = mix(col, hot*(1.1 + v), smoothstep(.55, 1., heat)*.55);
    col = col*(.3 + .7*n.z) + c*pow(1. - n.z, 2.6)*(.5 + heat);
    o = vec4(col*(.55 + 1.3*heat)*v_form.z, 1.);
  } else {
    if (d < .96) discard;
    float out_ = d - 1., ang = atan(v_p.y, v_p.x);
    vec3 q = vec3(cos(ang), sin(ang), 0.)*2.1 + vec3(seed);
    float rays = fbm(q + vec3(0., 0., d*.7 - u_time*.05)), fine = fbm(q*3.4 + vec3(0., 0., d*1.1 - u_time*.09));
    float glow_ = exp(-out_*4.6)*(.35 + 1.1*rays) + exp(-out_*1.8)*.3*smoothstep(.42, .75, rays)*fine;
    o = vec4(mix(c, vec3(1., .85, .7), .3*exp(-out_*8.))*glow_*(.18 + .95*heat)*v_form.z*smoothstep(3.4, 2.2, d), 0.);
  }
}
void world(float d) {
  float kind = v_form.y, seed = v_form.x*41.; vec3 c = v_color.rgb, L = normalize(v_light.xyz + vec3(0., 0., .001));
  float ringed = v_light.w;
  if (u_pass < .5) {
    if (d > 1.) discard;
    vec3 n = vec3(v_p, sqrt(1. - d*d));
    float tilt = v_form.w; vec3 t = vec3(n.x*cos(tilt) - n.y*sin(tilt), n.x*sin(tilt) + n.y*cos(tilt), n.z);
    vec3 q = spin(t, u_time*.12 + seed), col;
    if (kind < 2.5) {
      float land = fbm(q*2.4 + seed), pits = fbm(q*7. + seed);
      col = mix(c*.25, mix(c, vec3(.7, .5, .36), .45), smoothstep(.35, .65, land))*(.55 + .8*pits);
    } else if (kind < 3.5) {
      float ice = fbm(q*3. + seed), crack = pow(1. - abs(2.*fbm(q*4.6 + seed + ice) - 1.), 9.);
      col = mix(mix(c, vec3(.75, .92, 1.), .6), c*.4, crack)*(.65 + .6*ice);
    } else if (kind < 4.5) {
      float wave = fbm(q*vec3(2., 3.5, 2.) + seed)*1.5, bands = .5 + .5*sin(q.y*13. + wave*5. + seed);
      col = mix(c*.45, mix(c, vec3(1., .86, .7), .5), bands)*(.75 + .4*fbm(q*vec3(3., 14., 3.)));
    } else {
      float crust = fbm(q*3.3 + seed);
      col = c*.12*(.5 + crust);
      col += vec3(1.6, .42, .08)*pow(1. - abs(2.*fbm(q*3.6 + seed + 3.) - 1.), 10.);
    }
    float day = smoothstep(-.12, .5, dot(n, L));
    vec3 lit = col*(.17 + 1.15*day) + mix(c, vec3(.4, .8, 1.), .4)*pow(1. - n.z, 3.)*(.12 + .8*day);
    if (kind > 1.5 && kind < 3.5) {
      float cities = smoothstep(.62, .72, noise(q*15. + seed))*smoothstep(.45, .6, fbm(q*3. + seed + 7.));
      lit += vec3(1., .62, .24)*cities*(1. - smoothstep(-.1, .12, dot(n, L)))*.9*step(9., v_px);
    }
    o = vec4(mix(vec3(dot(lit, vec3(.3, .6, .1))), lit, 1.45)*v_color.a*v_form.z*.62, 1.);
  } else {
    vec3 col = vec3(0.); float alpha = 0.;
    if (d > .97) col += mix(c, vec3(.4, .8, 1.), .35)*exp(-(d - 1.)*9.)*.3*(.25 + max(0., dot(vec3(v_p/d, 0.), L)));
    if (ringed > .5) {
      float tilt = v_form.w + .3; vec2 e = vec2(v_p.x*cos(tilt) - v_p.y*sin(tilt), (v_p.x*sin(tilt) + v_p.y*cos(tilt))*3.4);
      float r = length(e);
      if (r > 1.3 && r < 2.3 && !(d < 1. && e.y < 0.)) {
        float grooves = .35 + .65*noise(vec3(r*17., seed, 0.)); grooves *= smoothstep(1.3, 1.38, r)*smoothstep(2.3, 2.15, r)*(1. - .8*smoothstep(.04, .0, abs(r - 1.82)));
        col += mix(c, vec3(1., .85, .68), .5)*grooves*.55; alpha = grooves*.5;
      }
    }
    o = vec4(col*v_color.a*v_form.z, alpha*v_form.z);
  }
}
// HoloCore: the black hole the galaxy turns round, ringed by a disc of glowing matter. Each ray is
// bent by the mass, so the far side of the disc lifts into view above and below the dark heart.
void core(float d) {
  if (u_pass < .5) discard;
  vec3 pos = vec3(v_p, 7.), dir = vec3(0., 0., -1.), col = vec3(0.); float clear = 1.;
  vec3 N = normalize(u_axis + vec3(.3, 0., .3)), U = normalize(cross(N, vec3(.31, .9, .27))), V = cross(N, U);
  vec3 spinAxis = cross(pos, dir); float h2 = dot(spinAxis, spinAxis), side = dot(pos, N);
  for (int i = 0; i < 90; i++) {
    float r = length(pos);
    if (r < 1.) { clear = 0.; break; }
    if (pos.z < -7. || clear < .02) break;
    float dt = clamp(r*.11, .05, .4);
    dir = normalize(dir - 1.15*h2*pos/pow(r, 5.)*dt);
    vec3 next = pos + dir*dt; float s = dot(next, N);
    if (s*side < 0.) {
      vec3 hit = mix(pos, next, side/(side - s)); float rr = length(hit);
      if (rr > 1.75 && rr < 5.6) {
        float ang = atan(dot(hit, V), dot(hit, U)) + u_time*.9/pow(rr, 1.5);
        float swirl = fbm(vec3(cos(ang)*2.6, sin(ang)*2.6, rr*2.7)), strands = noise(vec3(rr*9., cos(ang)*1.3, sin(ang)*1.3));
        float dens = smoothstep(1.75, 2.2, rr)*smoothstep(5.6, 3., rr)*smoothstep(.2, .72, swirl)*(.45 + .8*strands);
        float beam = pow(1. + .5*dot(normalize(cross(N, hit)), vec3(1., 0., 0.)), 2.);
        vec3 heat = mix(vec3(.85, .96, 1.)*2.6, vec3(1., .45, .13)*1.15, smoothstep(1.9, 4.3, rr));
        col += clear*heat*dens*beam; clear *= 1. - .75*dens;
      }
    }
    pos = next; side = s;
  }
  float halo = exp(-max(0., d - 1.)*1.1)*.05*smoothstep(6.4, 3., d);
  o = vec4((col + vec3(.3, .75, 1.)*halo)*v_form.z, (1. - clear)*v_form.z);
}
void main() {
  float d = length(v_p), kind = v_form.y;
  if (kind < .5) sun(d); else if (kind < 1.5) core(d); else world(d);
}`],

  // Built things among the worlds: AI tools are metal motherships, their chats small craft in
  // formation, and memories data crystals. Hulls are solid shapes traced per pixel.
  ship: [`layout(location=0) in vec4 a_at; layout(location=1) in vec4 a_color; layout(location=2) in vec4 a_form; layout(location=3) in vec4 a_light;
out vec2 v_p; flat out vec4 v_color; flat out vec4 v_form; flat out vec4 v_light; flat out float v_px;
void main() {
  vec2 c = corner()*1.15; v_p = c; v_color = a_color; v_form = a_form; v_light = a_light; v_px = a_at.w;
  gl_Position = place(a_at.xy + c*a_at.w, a_at.z);
}`, `in vec2 v_p; flat in vec4 v_color; flat in vec4 v_form; flat in vec4 v_light; flat in float v_px; out vec4 o;
uniform mat3 u_view;
float box(vec3 p, vec3 b) { vec3 q = abs(p) - b; return length(max(q, 0.)) + min(max(q.x, max(q.y, q.z)), 0.); }
float octa(vec3 p, float s) { p = abs(p); return (p.x + p.y + p.z - s)*.57735; }
float ring(vec3 p, float r, vec2 b) { vec2 q = abs(vec2(length(p.xz) - r, p.y)) - b; return length(max(q, 0.)) + min(max(q.x, q.y), 0.); }
vec3 turnY(vec3 p, float a) { float c = cos(a), s = sin(a); return vec3(p.x*c - p.z*s, p.y, p.x*s + p.z*c); }
float hull(vec3 p) {
  float kind = v_form.y;
  if (kind > 4.5) {
    // A satellite: a small body, two solar wings on a boom and a dish.
    vec3 q = turnY(p, u_time*.15 + v_form.x*6.);
    float d = min(box(q, vec3(.15, .2, .15)), box(q, vec3(.9, .012, .012)));
    d = min(d, box(vec3(abs(q.x) - .62, q.y, q.z), vec3(.29, .2, .012)));
    return min(d, max(abs(length(q - vec3(0., -.42, 0.)) - .2) - .012, q.y + .36));
  }
  if (kind < .5) {
    vec3 q = turnY(p, u_time*.12);
    float d = min(ring(q, .84, vec2(.07, .1)), ring(turnY(q, .4), .5, vec2(.03, .05)));
    d = min(d, min(box(q, vec3(.84, .022, .035)), box(q, vec3(.035, .022, .84))));
    d = min(d, length(q*vec3(1., 1.5, 1.)) - .24);
    return min(d, max(length(q.xz) - .055 - .05*step(.35, abs(q.y)), abs(q.y) - .62));
  }
  if (kind < 1.5) {
    float d = octa(p*vec3(1., .36, 1.), .34)*.95, a = atan(p.z, p.x) + u_time*.1, step_ = 6.28318/6.;
    a = mod(a, step_) - step_*.5; float r = length(p.xz);
    vec3 q = vec3(r*cos(a) - .68, p.y, r*sin(a));
    d = min(d, octa(q*vec3(1.2, .42, 1.5), .17)*.7);
    return min(d, ring(p, .52, vec2(.012, .02)));
  }
  if (kind < 2.5) {
    vec3 q = turnY(p, u_time*.1); float a = mod(atan(q.z, q.x), 1.0472) - .5236, r = length(q.xz);
    float d = (length(q*vec3(1., 3.6, 1.)) - .82)*.3;
    d = min(d, (length((q - vec3(0., .16, 0.))*vec3(1., 1.4, 1.)) - .27)*.7);
    return min(d, box(vec3(r*cos(a) - .84, q.y, r*sin(a)), vec3(.13, .03, .05)));
  }
  if (kind < 3.5) {
    float d = octa(vec3(p.x*2.7, p.y*4.4, p.z), .98)*.38; vec3 q = vec3(abs(p.x) - .34, p.y + abs(p.x)*.24 - .03, p.z + .3 + abs(p.x)*.55);
    d = min(d, box(q, vec3(.27, .014, .17))*.8);
    return min(d, box(vec3(abs(p.x) - .2, p.y, p.z + .52), vec3(.06, .055, .2)));
  }
  return octa(turnY(p, u_time*.3 + v_form.x*6.)*vec3(1.6, .95, 1.6), .85)*.6;
}
void main() {
  if (dot(v_p, v_p) > 1.3) discard;
  float h = v_form.w; mat3 toHull = mat3(cos(h), 0., sin(h), 0., -1., 0., -sin(h), 0., cos(h));
  vec3 from = toHull*(vec3(v_p, 1.4)*u_view), ray = toHull*(vec3(0., 0., -1.)*u_view), p = from;
  float t = 0., d = 1.;
  for (int i = 0; i < 56; i++) { p = from + ray*t; d = hull(p); if (d < .004 || t > 2.8) break; t += d*.9; }
  if (d > .02) discard;
  vec2 e = vec2(.006, -.006);
  vec3 n = normalize(e.xyy*hull(p + e.xyy) + e.yyx*hull(p + e.yyx) + e.yxy*hull(p + e.yxy) + e.xxx*hull(p + e.xxx));
  vec3 L = toHull*(normalize(v_light.xyz + 1e-4)*u_view), c = v_color.rgb; float kind = v_form.y, seed = v_form.x;
  float face = max(0., dot(n, -ray)), rim = pow(1. - face, 3.);
  if (kind > 3.5 && kind < 4.5) {
    float inner = fbm(p*4. + u_time*.12 + seed*9.);
    o = vec4((c*(.35 + 1.5*inner*face) + mix(c, vec3(1.), .5)*(rim*1.1 + pow(max(0., dot(reflect(ray, n), L)), 24.)*2.))*v_color.a*v_form.z, 1.);
    return;
  }
  vec3 cell = floor(p*vec3(15., 24., 15.)); float plate = noise(cell*.73 + seed*7.), seam = step(.09, fract(p.y*24.))*step(.07, fract(p.z*15.));
  vec3 steel = mix(vec3(.09, .11, .13), vec3(.36, .4, .44), plate)*(.55 + .45*seam);
  float key = max(0., dot(n, L)), shine = pow(max(0., dot(reflect(ray, n), L)), 34.);
  vec3 col = steel*(.1 + 1.5*key) + vec3(1., .8, .58)*shine*.9 + vec3(.05, .34, .44)*rim*.9 + vec3(.4, .16, .05)*max(0., -n.y)*.12;
  float windows = step(.8, noise(cell*1.9 + 31. + seed*5.))*step(.3, fract(p.x*15.))*step(.45, fract(p.y*24.));
  col += mix(vec3(1., .72, .36), c, .35)*windows*1.1*step(16., v_px);
  float strip = kind < .5 ? smoothstep(.02, .008, abs(p.y)) *step(.86, length(p.xz)) : kind < 1.5 ? pow(.5 + .5*sin(p.y*26. - u_time*1.6), 18.) : kind < 2.5 ? smoothstep(.02, .006, abs(p.y)) : smoothstep(.03, .01, abs(p.x))*step(0., p.y);
  col += c*strip*(1.5 + .5*sin(u_time*1.3 + seed*9.));
  if (kind > 4.5) {
    vec3 q = turnY(p, u_time*.15 + seed*6.);
    float wing = step(.32, abs(q.x))*step(abs(q.z), .03)*step(abs(q.y), .21), grid = step(.12, fract(q.x*11.))*step(.12, fract(q.y*11.));
    col = mix(steel*(.5 + 2.2*key) + shine, vec3(.03, .1, .3)*(.7 + 1.6*key)*(.4 + .6*grid) + c*.18*grid + shine*vec3(.5, .7, 1.)*.8, wing);
    col += c*2.6*smoothstep(.95, 1., sin(u_time*1.4 + seed*40.))*step(abs(q.x), .16)*step(.12, q.y);
  } else if (kind > 2.5) col += c*3.5*smoothstep(-.68, -.74, p.z);
  o = vec4(col*v_color.a*v_form.z, 1.);
}`],

  // Wormholes: a glass tube with light running through it from one world to the other.
  tube: [`layout(location=0) in vec4 a_at; layout(location=1) in vec4 a_run; layout(location=2) in vec3 a_color;
out vec4 v_run; out float v_u; out vec3 v_color;
void main() { v_u = a_at.w; v_run = a_run; v_color = a_color; gl_Position = place(a_at.xy, a_at.z); }`, `in vec4 v_run; in float v_u; in vec3 v_color; out vec4 o;
void main() {
  float t = v_run.x, len = v_run.y, seed = v_run.z, ang = asin(clamp(v_u, -1., 1.)), along = t*len/26.;
  float wall = pow(abs(v_u), 5.)*.55 + .035, soft = 1. - smoothstep(.94, 1., abs(v_u));
  float spiral = pow(.5 + .5*sin(ang*3. + along*2.1 - u_time*1.3 + seed*6.), 7.);
  float rings = pow(.5 + .5*cos(along*6.28318 - u_time*1.1), 26.)*.4;
  float gas = smoothstep(.35, .8, fbm(vec3(ang*1.4, along*.8 - u_time*.55, seed*20.)));
  float pulse = fract(t*1.3 - u_time*.09 + seed), rush = smoothstep(.86, .99, pulse)*(1. - smoothstep(.99, 1., pulse));
  float mouth = 1. + 1.6*pow(abs(2.*t - 1.), 8.);
  o = vec4((v_color*(wall + spiral*.3 + rings + gas*.32)*mouth + mix(v_color, vec3(1., .95, .9), .6)*rush*.9*(1. - v_u*v_u))*soft*v_run.w, 0.);
}`],

  // Inside a wormhole, while flying through it.
  tunnel: [FULLSCREEN, `in vec2 v_uv; out vec4 o;
uniform vec4 u_from, u_to; uniform float u_amount;
void main() {
  vec2 p = (v_uv*u_res - u_res*.5)/u_res.y; p += .07*vec2(sin(u_time*1.1), cos(u_time*.8));
  float r = length(p) + 1e-4, ang = atan(p.y, p.x), z = .32/r + u_time*2.4, twist = ang + .35*sin(z*.35);
  float gas = fbm(vec3(cos(twist)*1.7, sin(twist)*1.7, z*.55)), fil = pow(1. - abs(2.*fbm(vec3(cos(twist)*3., sin(twist)*3., z*.33)) - 1.), 7.);
  float rings = pow(.5 + .5*cos(z*3.1), 22.)*.35, streak = pow(noise(vec3(cos(twist)*22., sin(twist)*22., z*.22)), 6.)*3.;
  vec3 c = mix(u_from.rgb, u_to.rgb, smoothstep(.15, .85, u_amount == 0. ? 0. : u_to.a));
  float deep = smoothstep(.02, .5, r);
  vec3 col = c*(.09*gas + .5*fil + rings*.5 + streak*.45)*deep + mix(c, vec3(1., .95, .9), .5)*exp(-r*17.)*.9;
  float cover = smoothstep(0., 1., u_amount*1.9 - r*.55);
  o = vec4(col*cover, cover);
}`],

  prefilter: [FULLSCREEN, `in vec2 v_uv; out vec4 o; uniform sampler2D u_tex;
void main() {
  vec2 e = .5/vec2(textureSize(u_tex, 0));
  vec3 c = vec3(0.);
  for (int i = 0; i < 4; i++) {
    vec3 s = min(texture(u_tex, v_uv + e*vec2(i & 1, i >> 1)*2. - e).rgb, vec3(12.));
    c += s/(1. + max(s.r, max(s.g, s.b)))*.25;
  }
  c /= max(.05, 1. - max(c.r, max(c.g, c.b)));
  float b = max(c.r, max(c.g, c.b));
  o = vec4(c*smoothstep(.75, 1.7, b), 1.);
}`],
  down: [FULLSCREEN, `in vec2 v_uv; out vec4 o; uniform sampler2D u_tex;
void main() {
  vec2 e = 1./vec2(textureSize(u_tex, 0));
  o = vec4((texture(u_tex, v_uv).rgb*4. + texture(u_tex, v_uv + e).rgb + texture(u_tex, v_uv - e).rgb
    + texture(u_tex, v_uv + vec2(e.x, -e.y)).rgb + texture(u_tex, v_uv + vec2(-e.x, e.y)).rgb)/8., 1.);
}`],
  up: [FULLSCREEN, `in vec2 v_uv; out vec4 o; uniform sampler2D u_tex; uniform float u_gain;
void main() {
  vec2 e = 1./vec2(textureSize(u_tex, 0)); vec3 c = texture(u_tex, v_uv).rgb*4.;
  for (int i = -1; i <= 1; i += 2) c += 2.*(texture(u_tex, v_uv + vec2(e.x*float(i), 0.)).rgb + texture(u_tex, v_uv + vec2(0., e.y*float(i))).rgb)
    + texture(u_tex, v_uv + e*float(i)).rgb + texture(u_tex, v_uv + vec2(e.x, -e.y)*float(i)).rgb;
  o = vec4(c/16.*u_gain, 1.);
}`],
  streak: [FULLSCREEN, `in vec2 v_uv; out vec4 o; uniform sampler2D u_tex;
void main() {
  float e = 1./float(textureSize(u_tex, 0).x); vec3 c = vec3(0.);
  for (int i = -22; i <= 22; i++) { float x = float(i); c += max(texture(u_tex, v_uv + vec2(x*e*1.6, 0.)).rgb - .55, 0.)*exp(-abs(x)*.13); }
  o = vec4(c/15., 1.);
}`],
  // The film: bloom, an anamorphic streak, teal shadows against amber light, vignette and grain.
  film: [FULLSCREEN, `in vec2 v_uv; out vec4 o;
uniform sampler2D u_tex, u_bloom, u_flare; uniform float u_warp, u_light, u_glow;
void main() {
  vec2 q = v_uv - .5; float edge = dot(q, q); vec2 split = q*edge*(.0045 + .02*u_warp);
  vec3 c = vec3(texture(u_tex, v_uv + split).r, texture(u_tex, v_uv).g, texture(u_tex, v_uv - split).b);
  c += texture(u_bloom, v_uv).rgb*.26*u_glow;
  c += texture(u_flare, v_uv).rgb*vec3(.32, .72, 1.)*.16*u_glow;
  c *= 1.12*u_light;
  c = clamp(c*(2.51*c + .03)/(c*(2.43*c + .59) + .14), 0., 1.);
  float l = dot(c, vec3(.2126, .7152, .0722));
  c = mix(c*vec3(.86, 1.02, 1.1), c*vec3(1.07, 1., .9), smoothstep(.05, .6, l));
  c = mix(vec3(l), c, 1.12);
  c *= 1. - 1.05*smoothstep(.12, .62, edge);
  c = pow(max(c, 0.), vec3(1./2.2));
  vec2 g = gl_FragCoord.xy + fract(u_time*vec2(13.7, 7.3))*511.;
  float grain = fract(52.9829189*fract(dot(floor(g), vec2(.06711056, .00583715))));
  o = vec4(c + (grain - .5)*.018, 1.);
}`],
};

// A growing buffer of instances (or plain vertices) with its own layout.
class Batch {
  constructor(gl, sizes, instanced = true) {
    Object.assign(this, { gl, instanced, count: 0, stride: sizes.reduce((a, b) => a + b, 0) });
    this.data = new Float32Array(this.stride*1024);
    this.vao = gl.createVertexArray();
    this.buffer = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    sizes.reduce((offset, size, i) => {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, size, gl.FLOAT, false, this.stride*4, offset*4);
      if (instanced) gl.vertexAttribDivisor(i, 1);
      return offset + size;
    }, 0);
    if (instanced) {
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(4);
      gl.vertexAttribPointer(4, 2, gl.FLOAT, false, 0, 0);
    }
    gl.bindVertexArray(null);
  }

  // Room for one more instance: returns where it starts in the data.
  next() {
    const at = this.count++*this.stride;
    if (at + this.stride > this.data.length) {
      const bigger = new Float32Array(this.data.length*2);
      bigger.set(this.data);
      this.data = bigger;
    }
    return at;
  }

  push(...values) {
    const at = this.next();
    this.data.set(values, at);
  }

  upload() {
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.buffer);
    this.gl.bufferData(this.gl.ARRAY_BUFFER, this.data.subarray(0, this.count*this.stride), this.gl.STREAM_DRAW);
  }

  draw() {
    const { gl } = this;
    if (!this.count) return;
    gl.bindVertexArray(this.vao);
    if (this.instanced) gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count);
    else gl.drawArrays(gl.TRIANGLES, 0, this.count);
  }
}

const LINEAR = new Map();
function linear(hex) {
  if (!LINEAR.has(hex)) LINEAR.set(hex, [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16)/255)**2.2));
  return LINEAR.get(hex);
}

class Galaxy {
  // Returns null where WebGL2 or HDR targets are missing; the map then keeps its 2D drawing.
  static create(canvas, onLost) {
    try {
      const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'high-performance' });
      if (!gl || !gl.getExtension('EXT_color_buffer_float')) return null;
      return new Galaxy(gl, canvas, onLost);
    } catch (error) {
      console.warn('HoloCore star map: using 2D drawing.', error);
      return null;
    }
  }

  constructor(gl, canvas, onLost) {
    this.gl = gl;
    this.canvas = canvas;
    canvas.addEventListener('webglcontextlost', event => { event.preventDefault(); if (!this.gone) onLost(); });
    this.programs = {};
    for (const [name, [vertex, fragment]] of Object.entries(SHADERS)) this.programs[name] = this.compile(name, vertex, fragment);
    this.empty = gl.createVertexArray();
    this.lines = new Batch(gl, [4, 4, 4, 4]);
    this.sprites = new Batch(gl, [4, 4, 4]);
    this.bodies = new Batch(gl, [4, 4, 4, 4]);
    this.ships = new Batch(gl, [4, 4, 4, 4]);
    this.clouds = new Batch(gl, [4, 4, 4]);
    this.tubes = new Batch(gl, [4, 4, 3], false);
    this.stars = new Batch(gl, [4, 4]);
    this.quality = 1;
    this.seedSky();
    const random = skyRandom(7741), grain = new Uint8Array(32*32*32).map(() => random()*256);
    this.noise = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, this.noise);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, 32, 32, 32, 0, gl.RED, gl.UNSIGNED_BYTE, grain);
    for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, side, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }

  compile(name, vertex, fragment) {
    const { gl } = this;
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, CORNER + vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, GLSL + source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(name + ': ' + gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(name + ': ' + gl.getProgramInfoLog(program));
    const uniforms = {};
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
      const { name: uniform } = gl.getActiveUniform(program, i);
      uniforms[uniform] = gl.getUniformLocation(program, uniform);
    }
    return { program, uniforms };
  }

  // Most stars are far and barely shift as the camera moves; a few near motes rush past in flight.
  seedSky() {
    const random = skyRandom(90210), band = [0.32, 0.86, -0.4], norm = Math.hypot(...band);
    for (let i = 0; i < 7600; i++) {
      const mote = i >= 6600;
      let dir;
      for (let attempt = 0; attempt < 6; attempt++) {
        const z = 2*random() - 1, a = TURN*random(), r = Math.sqrt(1 - z*z);
        dir = [r*Math.cos(a), r*Math.sin(a), z];
        const h = dot(dir, band)/norm;
        if (random() < 0.16 + Math.exp(-h*h*14)) break;
      }
      const bright = random()**9;
      const reach = mote ? 0.4 + 1.5*random() : 1;
      this.stars.push(dir[0]*reach, dir[1]*reach, dir[2]*reach, mote ? 0.45 + 0.5*random() : 0.02 + 0.14*random()**2,
        mote ? 0.6 + 0.3*random() : 0.5 + 0.35*random() + 1.1*bright, random(), random(), mote ? 0.12 : 0.1 + 0.4*random()**3 + 2.6*bright);
    }
    this.stars.upload();
  }

  resize(w, h, ratio) {
    Object.assign(this, { w, h, ratio });
    this.allocate();
  }

  allocate() {
    const { gl } = this;
    for (const t of this.targets || []) { gl.deleteTexture(t.texture); gl.deleteFramebuffer(t.frame); }
    if (this.depth) gl.deleteRenderbuffer(this.depth);
    this.targets = [];
    const scale = Math.min(1.5, this.ratio)*this.quality;
    const W = Math.max(2, Math.round(this.w*scale)), H = Math.max(2, Math.round(this.h*scale));
    this.canvas.width = W;
    this.canvas.height = H;
    const target = (w, h) => {
      const texture = gl.createTexture(), frame = gl.createFramebuffer();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, w, h);
      for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      const made = { texture, frame, w, h };
      this.targets.push(made);
      return made;
    };
    const part = n => [Math.max(2, Math.ceil(W/n)), Math.max(2, Math.ceil(H/n))];
    this.gas = target(...part(3));
    this.sky = target(W, H);
    this.scene = target(W, H);
    this.depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, W, H);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.depth);
    this.bloom = [2, 4, 8, 16, 32, 64].map(n => target(...part(n)));
    this.flare = target(...part(8));
  }

  use(name, values = {}) {
    const { gl } = this, { program, uniforms } = this.programs[name];
    gl.useProgram(program);
    if (uniforms.u_res) gl.uniform2f(uniforms.u_res, this.w, this.h);
    if (uniforms.u_time) gl.uniform1f(uniforms.u_time, this.time);
    if (uniforms.u_noise) {
      gl.activeTexture(gl.TEXTURE7);
      gl.bindTexture(gl.TEXTURE_3D, this.noise);
      gl.uniform1i(uniforms.u_noise, 7);
    }
    let unit = 0;
    for (const [key, value] of Object.entries(values)) {
      const at = uniforms[key];
      if (!at) continue;
      if (value.texture) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, value.texture);
        gl.uniform1i(at, unit++);
      } else if (value.length === 9) gl.uniformMatrix3fv(at, false, value);
      else if (value.length) gl['uniform' + value.length + 'fv'](at, value);
      else gl.uniform1f(at, value);
    }
  }

  into(target) {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.frame : null);
    gl.viewport(0, 0, target ? target.w : this.canvas.width, target ? target.h : this.canvas.height);
  }

  fill(name, target, values) {
    this.into(target);
    this.use(name, values);
    this.gl.bindVertexArray(this.empty);
    this.gl.drawArrays(this.gl.TRIANGLE_STRIP, 0, 4);
  }

  begin() {
    for (const batch of [this.lines, this.sprites, this.bodies, this.ships, this.clouds, this.tubes]) batch.count = 0;
  }

  line(a, b, width, from, to, alphaFrom, alphaTo = alphaFrom, dash = 0) {
    const at = this.lines.next(), d = this.lines.data;
    d[at] = a.x; d[at + 1] = a.y; d[at + 2] = a.depth; d[at + 3] = width;
    d[at + 4] = b.x; d[at + 5] = b.y; d[at + 6] = b.depth; d[at + 7] = dash;
    d[at + 8] = from[0]; d[at + 9] = from[1]; d[at + 10] = from[2]; d[at + 11] = alphaFrom;
    d[at + 12] = to[0]; d[at + 13] = to[1]; d[at + 14] = to[2]; d[at + 15] = alphaTo;
  }

  sprite(p, size, color, alpha, kind = 0, seed = 0) {
    const at = this.sprites.next(), d = this.sprites.data;
    d[at] = p.x; d[at + 1] = p.y; d[at + 2] = p.depth; d[at + 3] = size;
    d[at + 4] = color[0]; d[at + 5] = color[1]; d[at + 6] = color[2]; d[at + 7] = alpha;
    d[at + 8] = kind; d[at + 9] = seed; d[at + 10] = 0; d[at + 11] = 0;
  }

  render({ time, light, glow, camera, view, pan, focal, stretch, mass, axis, fade, tunnel }) {
    const { gl } = this;
    this.time = time;
    // The view matrix by columns: how project() turns a world direction to the screen.
    const was = this.last || { camera, view };
    for (const batch of [this.lines, this.sprites, this.bodies, this.ships, this.clouds, this.tubes]) batch.upload();
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    this.fill('sky', this.gas, { u_view: view, u_focal: focal });
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    this.use('nebula');
    this.clouds.draw();
    gl.disable(gl.BLEND);
    this.fill('backdrop', this.sky, { u_tex: this.gas, u_mass: [0, 0, 0] });
    gl.enable(gl.BLEND);
    this.use('stars', { u_view: view, u_view0: was.view, u_cam: camera, u_cam0: was.camera, u_pan: pan, u_focal: focal, u_stretch: stretch, u_fade: fade });
    this.stars.draw();
    this.last = { camera, view };

    gl.disable(gl.BLEND);
    this.fill('backdrop', this.scene, { u_tex: this.sky, u_mass: mass });
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.clearDepth(1);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.depthFunc(gl.LEQUAL);
    this.use('body', { u_pass: 0, u_axis: axis });
    this.bodies.draw();
    this.use('ship', { u_view: view });
    this.ships.draw();
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.use('line');
    this.lines.draw();
    this.use('tube');
    this.tubes.draw();
    this.use('body', { u_pass: 1, u_axis: axis });
    this.bodies.draw();
    this.use('sprite');
    this.sprites.draw();
    gl.disable(gl.DEPTH_TEST);
    if (tunnel) this.fill('tunnel', this.scene, { u_from: [...tunnel.from, 1], u_to: [...tunnel.to, tunnel.progress], u_amount: tunnel.amount });

    gl.disable(gl.BLEND);
    this.fill('prefilter', this.bloom[0], { u_tex: this.scene });
    for (let i = 1; i < this.bloom.length; i++) this.fill('down', this.bloom[i], { u_tex: this.bloom[i - 1] });
    this.fill('streak', this.flare, { u_tex: this.bloom[2] });
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    for (let i = this.bloom.length - 1; i > 0; i--) this.fill('up', this.bloom[i - 1], { u_tex: this.bloom[i], u_gain: 0.62 });
    gl.disable(gl.BLEND);
    this.fill('film', null, { u_tex: this.scene, u_bloom: this.bloom[0], u_flare: this.flare, u_warp: Math.min(1, stretch/12), u_light: light, u_glow: glow });
    gl.bindVertexArray(null);
  }

  // Drop resolution a step when the graphics card cannot hold the frame rate.
  pace(gap) {
    if (gap > 100) return;
    this.average = (this.average ?? 16)*0.97 + gap*0.03;
    this.frames = (this.frames || 0) + 1;
    if (this.frames < 120 || this.average < 24 || this.quality <= 0.5) return;
    this.quality = Math.max(0.5, this.quality - 0.2);
    this.frames = 0;
    this.average = 16;
    this.allocate();
  }

  destroy() {
    this.gone = true;
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

class ActivityMap {
  constructor(parent, data, actions) {
    this.actions = actions;
    this.root = mapElement(parent, 'div', 'root');
    this.win = parent.ownerDocument.defaultView;
    this.motion = actions.motion ?? !this.win.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.flow = actions.flow ?? true;
    this.look = lookOf(actions.look);
    this.load(data);
    this.buildView(parent);
    this.layout();
  }

  load(data, previous) {
    const priorEdges = new Map((this.edges || []).map(edge => [edge.key, edge]));
    const compare = previous && previous !== data;
    this.hasEvents = data.files.some(item => item.reads != null);
    this.nodes = new Map();
    const tools = withAgents(data);
    for (const type of Object.keys(MAP_TYPES)) {
      for (const item of type === 'agents' ? tools.agents : data[type]) {
        const title = mapTitle(type, item);
        // Projects are suns coloured by temperature; workspaces and topics are planets in their kind's colour.
        const kind = kindOf(item);
        const style = type === 'projects' ? { ...MAP_TYPES[type], name: KINDS[kind].label,
          color: KINDS[kind].color, sun: kind === 'project' }
          : MAP_TYPES[type];
        this.nodes.set(item.id, { ...style, type, item, id: item.id, title, neighbors: new Set(), activity: new Map(),
          search: [title, item.path, item.project, item.kind, item.model, item.status,
            type === 'files' ? fileSummary(item) : ''].join(' ').toLowerCase() });
      }
    }
    this.nodes.set(CORE, { name: 'HoloCore Home', color: '#eafcff', radius: 24, type: 'core', id: CORE, title: 'HoloCore Home',
      item: { id: CORE, name: 'HoloCore Home' }, neighbors: new Set(), activity: new Map(), search: 'holocore home' });
    // Every home and every AI tool is joined to HoloCore by a bridge.
    const bridges = [...data.projects, ...tools.agents].map(item => ({ source: CORE, target: item.id }));
    this.edges = [];
    for (const link of [...withProjectFiles(data), ...tools.links, ...bridges]) {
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
    const { yaw, pitch, zoom, panX, panY, target, filter, eventFilter } = this;
    const query = this.input.value, scroll = this.list.scrollTop, start = this.input.selectionStart;
    const end = this.input.selectionEnd;
    const selected = this.selected?.id;
    this.load(data, previous);
    this.layout();
    this.focus(selected, false);
    if (selected && !this.selected) this.resetCamera();
    else Object.assign(this, { yaw, pitch, zoom, panX, panY, target });
    Object.assign(this, { filter, eventFilter: this.hasEvents ? eventFilter : '' });
    this.input.value = query;
    this.input.setSelectionRange(start, end);
    this.listItems();
    this.list.scrollTop = scroll;
  }

  buildView(parent) {
    this.stage = mapElement(this.root, 'div', 'stage');
    const space = mapElement(this.stage, 'canvas', 'space');
    space.setAttribute('aria-hidden', 'true');
    this.gpu = Galaxy.create(space, () => {
      // The graphics card dropped the map: carry on in 2D.
      this.gpu = null;
      space.hidden = true;
      this.requestDraw();
    });
    space.hidden = !this.gpu;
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
    this.names = NAMES[this.actions.names] ? this.actions.names : 'auto';
    const names = mapButton(controls, NAMES[this.names], () => {
      this.names = { auto: 'all', all: 'off', off: 'auto' }[this.names];
      names.textContent = NAMES[this.names];
      this.actions.setNames?.(this.names);
      this.requestDraw();
    });
    names.title = 'Auto: names for projects and close-ups. All: every name. Off: no names; hover to identify.';
    this.buildLook(controls);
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

  buildLook(controls) {
    const panel = mapElement(this.stage, 'div', 'look');
    panel.hidden = true;
    const button = mapButton(controls, 'View', () => {
      panel.hidden = !panel.hidden;
      button.setAttribute('aria-expanded', String(!panel.hidden));
    });
    button.title = 'Choose what the map shows, and its brightness, sizes, speed and spacing';
    button.setAttribute('aria-expanded', 'false');
    panel.onkeydown = event => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      button.click();
      button.focus();
    };
    const fill = () => {
      panel.replaceChildren();
      mapElement(panel, 'div', 'look-title', 'Show');
      const ticks = mapElement(panel, 'div', 'look-ticks');
      for (const [key, name] of Object.entries(LAYERS)) {
        const row = mapElement(ticks, 'label', 'look-tick');
        const box = mapElement(row, 'input', 'look-box');
        box.type = 'checkbox';
        box.checked = !this.look.hide[key];
        box.onchange = () => {
          if (box.checked) delete this.look.hide[key];
          else this.look.hide[key] = true;
          this.changeLook();
        };
        mapElement(row, 'span', 'look-name', name);
      }
      mapElement(panel, 'div', 'look-title', 'Adjust');
      for (const [key, [name, low, high]] of Object.entries(DIALS)) {
        const row = mapElement(panel, 'label', 'look-dial');
        mapElement(row, 'span', 'look-name', name);
        const dial = mapElement(row, 'input', 'look-range');
        Object.assign(dial, { type: 'range', min: low, max: high, step: 0.05 });
        dial.value = this.look[key];
        const value = mapElement(row, 'span', 'look-value', Math.round(this.look[key]*100) + '%');
        dial.oninput = () => {
          this.look[key] = Number(dial.value);
          value.textContent = Math.round(this.look[key]*100) + '%';
          if (key === 'space') this.spread();
          this.requestDraw();
        };
        dial.onchange = () => this.changeLook();
      }
      mapButton(panel, 'Reset to defaults', () => {
        this.look = lookOf();
        this.spread();
        this.changeLook();
        fill();
        panel.querySelector('button').focus();
      });
    };
    fill();
  }

  changeLook() {
    this.hovered = null;
    this.tip.hidden = true;
    this.actions.setLook?.({ ...this.look, hide: { ...this.look.hide } });
    this.stale = true;
    this.requestDraw();
  }

  hides(layer) { return !!this.look?.hide[layer]; }

  // The layer a node belongs to; projects and HoloCore itself always show.
  layerOf(node) {
    if (node.type === 'files') return (node.object ??= objectOf(node.item)) + 's';
    return node.type;
  }

  // Move the projects apart or together about the centre, keeping their arrangement.
  spread() {
    const space = this.look?.space ?? 1, homes = [...this.shown].filter(n => n.place);
    for (const home of homes) home.xyz = home.cluster.center = home.place.map(n => n*space);
    this.extent = Math.max(0.3, ...homes.map(home => Math.hypot(...home.xyz) + home.cluster.size));
    if (this.w && !this.jump) {
      if (!this.selected) this.glide = { zoom: this.viewOf(null).zoom };
      else if (this.selected.cluster) this.target = this.viewOf(this.selected).target;
    }
  }

  destroy() {
    this.destroyed = true;
    this.gpu?.destroy();
    this.observer.disconnect();
    this.visibility.disconnect();
    this.root.ownerDocument.removeEventListener('visibilitychange', this.onVisibility);
    this.win.cancelAnimationFrame(this.frame);
    this.win.cancelAnimationFrame(this.pending);
  }

  focus(id, travel = true) {
    const node = this.nodes.get(id), before = this.selected;
    if (travel && node && node === this.selected) return;
    const returning = !node && this.selected;
    if (travel && node && !this.selected && this.zoom) {
      this.overview = { zoom:this.zoom, panX:this.panX, panY:this.panY, target:[...this.target] };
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
        core: ['Your HoloCore Home', plural([...node.neighbors].filter(n => n.type === 'projects').length, 'home'),
          plural([...node.neighbors].filter(n => n.type === 'agents').length, 'AI tool')],
        agents: ['AI tool', plural(node.neighbors.size, 'session'),
          plural(new Set([...node.neighbors].map(n => n.item.project)).size, 'project')],
      };
      const description = meta[node.type].filter(Boolean).join(' · ');
      mapElement(this.detail, 'div', 'meta', description);
      if (node.type === 'files' && item.path) {
        mapButton(this.detail, 'Open file', () => this.actions.open(item.path));
      }
      if (node.type === 'projects' && this.actions.openProject && this.actions.current !== item.project) {
        mapButton(this.detail, 'Open ' + KINDS[kindOf(item)].label.toLowerCase(), () => this.actions.openProject(item.project));
      }
      for (const hole of (this.gpu && this.wormholes || []).filter(h => h.a === node || h.b === node)) {
        const far = hole.a === node ? hole.b : hole.a;
        mapButton(this.detail, 'Wormhole to ' + far.title, () => this.focus(far.id)).title =
          'Both projects were worked on with ' + hole.tools.map(tool => AGENTS[tool] || tool).join(', ');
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
    this.listItems();
    if (!travel) return;
    this.jump = null;
    if (!this.zoom) this.resetCamera();
    const to = returning && this.overview ? this.overview : this.viewOf(node);
    if (!this.motion || !this.w) {
      Object.assign(this, to);
      this.requestDraw();
      return;
    }
    this.glide = this.drift = this.visiting = null;
    const from = { zoom:this.zoom, panX:this.panX, panY:this.panY, target:[...this.target] };
    this.jump = focusCamera(from, to, this.elapsed);
    const hole = this.gpu && !this.hides('wormholes') && this.wormholeBetween(before, node);
    if (hole) Object.assign(this.jump, { hole, colors: [before.color, node.color], duration: 3.2 });
    this.animate();
  }

  wormholeBetween(a, b) {
    return a && b && this.wormholes?.find(h => (h.a === a && h.b === b) || (h.a === b && h.b === a));
  }

  // The first look: glide in from deep space while the universes light up from the centre out.
  openingShot() {
    this.introAt = this.elapsed || 0.001;
    const to = this.viewOf(null);
    this.jump = { ...focusCamera({ ...to, zoom: to.zoom*0.16, target: [0.5, -0.5, 0.3] }, to, this.elapsed), duration: 5.5, opening: true };
    this.yaw = -1.1;
    this.pitch = 0.3;
  }

  // Where the camera rests for a selection: a project's cluster fills the view; anything else
  // is brought close enough to read its neighbours.
  viewOf(node) {
    if (!node || node.type === 'core') return { zoom:Math.min(MAX_ZOOM, 1.1/(this.extent || 1)), panX:0, panY:0, target:[0, 0.1, 0] };
    if (node.type === 'agents') {
      // An AI tool's space: every session it ran, in whichever universe, framed together.
      const points = [...node.neighbors].map(n => n.xyz).filter(Boolean);
      if (!points.length) return { zoom:this.zoom || 1, panX:0, panY:0, target:[...node.xyz] };
      const mid = [0, 1, 2].map(k => points.reduce((sum, p) => sum + p[k], 0)/points.length);
      const reach = Math.max(0.08, ...points.map(p => Math.hypot(p[0] - mid[0], p[2] - mid[2])));
      return { zoom:Math.min(MAX_ZOOM, 0.7/reach), panX:0, panY:0, target:mid };
    }
    if (node.cluster) {
      const [x, y, z] = node.cluster.center, chats = node.cluster.lobes?.some(lobe => lobe.kind === 'chats');
      return { zoom:Math.min(MAX_ZOOM, 0.86/node.cluster.size), panX:0, panY:0,
        target:[x, y + (chats ? REGIONS.chats.drop*node.cluster.size/2 : 0), z] };
    }
    const zoom = node.moon?.folder ? this.closeTo(node.moon.folder) : Math.min(MAX_ZOOM, Math.max(this.zoom || 1, 2.6));
    return { zoom, panX:0, panY:0, target:[...node.xyz] };
  }

  // A multiverse shaped like an orb. HoloCore sits at the centre with the AI tools close round it;
  // every home is a universe in its own colour, the most recently active nearest the core, and
  // each is joined to HoloCore by a bridge.
  layout() {
    this.shown = new Set();
    const recent = item => Date.parse(item.last_activity || '') || 0;
    const homes = [...this.nodes.values()].filter(n => n.type === 'projects')
      .sort((a,b) => recent(b.item) - recent(a.item) || a.id.localeCompare(b.id));
    const members = new Map(homes.map(home => [home, []]));
    // The AI tools in use share each chat disc evenly, in the same order everywhere.
    this.tools = [...new Set([...this.nodes.values()].filter(n => n.type === 'sessions').map(n => n.item.agent || 'other'))].sort();
    const free = node => node.type === 'projects' || node.type === 'agents' || node.type === 'core';
    for (const node of this.nodes.values()) {
      node.home = null;
      if (free(node)) continue;
      const home = this.nodes.get('project:' + node.item.project)
        || [...node.neighbors].find(n => n.type === 'projects');
      if (members.has(home)) node.home = home;
    }
    // Anything still without a home joins the home of something it is linked to.
    for (let changed = true; changed;) {
      changed = false;
      for (const node of this.nodes.values()) {
        if (node.home || free(node)) continue;
        node.home = [...node.neighbors].find(n => n.home)?.home || null;
        changed ||= !!node.home;
      }
    }
    for (const node of this.nodes.values()) if (node.home) members.get(node.home).push(node);
    // Cluster size grows with what it holds, and together the universes fill the orb.
    const raw = homes.map(home => Math.sqrt(2 + members.get(home).length));
    const scale = 0.55 / Math.cbrt(raw.reduce((sum, r) => sum + r*r*r, 0) || 1);
    const order = [...homes].sort((a, b) => hashUnit(a.id) - hashUnit(b.id));
    homes.forEach((home, i) => {
      const size = Math.min(0.4, raw[i]*scale);
      const reach = 0.35 + 0.6*Math.cbrt((i + 0.5)/homes.length);
      const direction = spherePoint(order.indexOf(home), homes.length, 1, 0.4);
      home.cluster = { size, center: direction.map(n => n*reach) };
    });
    // As in a force graph, similar universes drift together: ones the same AI tool worked in pull
    // hardest, then ones that live in the same parent folder or are the same kind of home.
    const toolsOf = new Map(homes.map(home => [home, new Set(members.get(home)
      .filter(n => n.type === 'sessions').map(n => n.item.agent || 'other'))]));
    const parentOf = home => String(home.item.root || '').replace(/[\\/][^\\/]*[\\/]?$/, '').toLowerCase();
    const affinity = (a, b) => [...toolsOf.get(a)].filter(x => toolsOf.get(b).has(x)).length*1.6
      + (parentOf(a) && parentOf(a) === parentOf(b) ? 0.5 : 0) + (kindOf(a.item) === kindOf(b.item) ? 0.15 : 0);
    // Mass is what a project holds: heavy ones draw lighter ones in and barely move themselves.
    const heaviest = Math.max(1, ...homes.map(home => members.get(home).length));
    for (const home of homes) home.cluster.mass = 0.05 + members.get(home).length/heaviest;
    const pairs = [];
    for (let i = 0; i < homes.length; i++) for (let j = i+1; j < homes.length; j++) {
      const a = homes[i].cluster, b = homes[j].cluster;
      pairs.push([a, b, affinity(homes[i], homes[j]) + 1.1*Math.max(a.mass, b.mass), a.mass/(a.mass + b.mass)]);
    }
    // A universe's real outline: its files ball, plus the chat layer hanging below it when it has one.
    const chatty = new Set(homes.filter(home => members.get(home).some(n => n.type !== 'files')));
    const body = home => {
      const { center, size } = home.cluster;
      return chatty.has(home) ? { c: [center[0], center[1] + 0.95*size, center[2]], r: 1.5*size }
        : { c: center, r: 1.3*size };
    };
    // Settle overlaps, and keep the centre clear for HoloCore and the AI tools.
    const settle = () => {
      for (let i = 0; i < homes.length; i++) {
        const a = homes[i].cluster;
        const out = Math.hypot(...a.center) || 1e-6, room = 0.5 + 1.2*a.size;
        if (out < room) a.center = a.center.map(n => n*room/out);
        for (let j = i+1; j < homes.length; j++) {
          const b = homes[j].cluster;
          const p = body(homes[i]), q = body(homes[j]);
          const d = q.c.map((n, k) => n - p.c[k]);
          const gap = Math.hypot(...d) || 1e-6, need = 1.5*(p.r + q.r);
          if (gap >= need) continue;
          const push = (need - gap)/gap, share = a.mass/(a.mass + b.mass);
          for (let k = 0; k < 3; k++) { a.center[k] -= d[k]*push*(1 - share); b.center[k] += d[k]*push*share; }
        }
      }
    };
    for (let pass = 0; pass < 160; pass++) {
      const cool = 1 - pass/180;
      // Gravity toward the centre packs the universes into one ball.
      for (const home of homes) home.cluster.center = home.cluster.center.map(n => n*(1 - 0.03*cool));
      for (const [a, b, w, share] of pairs) {
        const d = b.center.map((n, k) => n - a.center[k]);
        const gap = Math.hypot(...d) || 1e-6, rest = 1.6*(a.size + b.size);
        if (gap <= rest) continue;
        // Gravity fades with distance, so projects gather round the nearest heavy one.
        const pull = Math.min(0.2, 0.02*w*cool/(1 + 9*gap*gap))*(gap - rest)/gap;
        for (let k = 0; k < 3; k++) { a.center[k] += d[k]*pull*(1 - share); b.center[k] -= d[k]*pull*share; }
      }
      settle();
    }
    // Round the ball off: spread the universes evenly through a sphere by their distance from the
    // centre, keeping their directions, so the overview reads as one round cluster.
    const byReach = [...homes].sort((a, b) => Math.hypot(...a.cluster.center) - Math.hypot(...b.cluster.center));
    const outer = Math.max(...homes.map(home => Math.hypot(...home.cluster.center)), 0.3);
    byReach.forEach((home, i) => {
      const now = Math.hypot(...home.cluster.center) || 1e-6;
      const even = Math.max(0.5 + 1.2*home.cluster.size, outer*0.92*Math.cbrt((i + 0.5)/homes.length));
      // Only partly, so the groups gravity made still show.
      home.cluster.center = home.cluster.center.map((n, k) => n*(0.65 + 0.35*even/now)*(k === 1 ? 0.85 : 1));
    });
    for (let pass = 0; pass < 60; pass++) settle();
    // Colour by place in the orb, so the whole sky reads as one gradient; files take a paler shade.
    const xs = homes.map(home => home.cluster.center[0] + 0.35*home.cluster.center[1]);
    const low = Math.min(...xs), high = Math.max(...xs);
    homes.forEach((home, i) => {
      home.color = gradientColor(high > low ? (xs[i] - low)/(high - low) : 0.5);
      home.glowing = temperatureOf(home.item).glow;
      const held = members.get(home).filter(n => n.type === 'files').length;
      const lighter = homes.filter(other => other.cluster.mass < home.cluster.mass).length;
      home.star = starOf(home, lighter/Math.max(1, homes.length - 1), held, [...toolsOf.get(home)].filter(x => x !== 'other').length,
        i === 0 && recent(home.item) > 0);
      const shade = mixHex(home.color, '#ffffff', 0.3);
      for (const node of members.get(home)) if (node.type === 'files') node.color = shade;
    });
    // Worlds an AI tool worked in are linked by Einstein–Rosen bridges, sun to sun.
    this.wormholes = [];
    for (let i = 0; i < homes.length; i++) for (let j = i+1; j < homes.length; j++) {
      const shared = [...toolsOf.get(homes[i])].filter(x => x !== 'other' && toolsOf.get(homes[j]).has(x));
      if (shared.length) {
        const key = homes[i].id + '~' + homes[j].id;
        this.wormholes.push({ a: homes[i], b: homes[j], tools: shared, key, phase: linkPhase(key) });
      }
    }
    for (const home of homes) {
      home.place = home.cluster.center;
      this.shown.add(home);
      this.cluster(home, members.get(home));
    }
    this.spread();
    const core = this.nodes.get(CORE);
    if (core) {
      core.xyz = [0, 0, 0];
      this.shown.add(core);
    }
    // The AI tools circle HoloCore closely; their bridges reach out to every session they ran.
    const agents = [...this.nodes.values()].filter(n => n.type === 'agents');
    agents.forEach((agent, i) => {
      agent.ring = TURN*(i + 0.5)/agents.length;
      agent.lift = i % 2 ? 0.07 : -0.07;
      this.shown.add(agent);
    });
    this.placeOrbits(this.orbit || 0);
    this.connections = this.edges.filter(edge => this.shown.has(edge.a) && this.shown.has(edge.b));
    rankRoutes(this.connections);
    this.setStatus(this.status || 'Snapshot');
  }

  // One universe, in unit coordinates scaled to the cluster's size. Its folders are planets round the
  // sun, with their files as moons (see solarSystem); its AI sessions, memories and chats lie in a disc
  // beneath it. Only link lines cross between the two layers.
  cluster(home, nodes) {
    const { size } = home.cluster;
    const at = (center, offset) => center.map((n, k) => n + offset[k]);
    const files = nodes.filter(n => n.type === 'files');
    const chats = nodes.filter(n => n.type !== 'files');
    const fileCenter = [0, 0, 0], chatCenter = [0, REGIONS.chats.drop, 0];
    const lobes = [];
    const folders = [];
    if (files.length) {
      const R = REGIONS.files.radius;
      lobes.push({ kind: 'files', center: fileCenter, radius: R });
      folders.push(...solarSystem(home, files));
    }
    if (chats.length) {
      const R = REGIONS.chats.radius;
      lobes.push({ kind: 'chats', center: chatCenter, radius: R });
      const sessions = chats.filter(n => n.type !== 'memories').sort((a, b) => a.id.localeCompare(b.id));
      const memories = chats.filter(n => n.type === 'memories').sort((a, b) => a.id.localeCompare(b.id));
      // The same laws as the overview, one level down: each AI tool that worked here has its own small
      // cluster beneath the files, holding that tool's chats and the memories they made. Memories made
      // for the whole project form a cluster of their own. The same bearing is used in every universe.
      const tools = this.tools;
      const groups = new Map();
      for (const session of sessions) {
        const agent = session.item.agent || 'other';
        if (!groups.has(agent)) groups.set(agent, []);
        groups.get(agent).push(session);
      }
      const owner = new Map();
      for (const memory of memories) {
        const session = [...memory.neighbors].find(n => sessions.includes(n));
        const key = session ? session.item.agent || 'other' : 'project';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(memory);
        if (session) owner.set(memory, session);
      }
      const keys = [...groups.keys()].sort((a, b) => (a === 'project') - (b === 'project') || tools.indexOf(a) - tools.indexOf(b));
      home.cluster.sectors = [];
      keys.forEach((key, g) => {
        const list = groups.get(key);
        const slot = key === 'project' ? tools.length : Math.max(0, tools.indexOf(key));
        const angle = TURN*(slot + 0.5)/(tools.length + 1);
        const spread = keys.length > 1 ? R*0.75 : 0;
        const center = at(chatCenter, [spread*Math.cos(angle), 0, spread*Math.sin(angle)]);
        const radius = R*(0.22 + 0.28*Math.sqrt(list.length/chats.length));
        home.cluster.sectors.push({ agent: key, center, radius });
        list.forEach((node, i) => {
          node.local = at(center, spherePoint(i, list.length, radius*Math.sqrt((i + 0.5)/list.length), hashUnit(key)*TURN));
          node.folderCenter = center;
        });
        // A memory is held near the chat that made it.
        const springs = list.filter(n => owner.has(n)).map(n => [n, owner.get(n), 1.4]);
        settleForces(list, springs, radius, center);
      });
    }
    // Loose matter: the chat layer is a gas cloud, a dust ring or a debris field, and every universe
    // trails a faint dust halo at its edge. Which one a universe gets is fixed by its name.
    const matter = [];
    const seed = skyRandom(1 + Math.floor(hashUnit(home.id + ':matter')*2147483000));
    const style = ['gas', 'dust', 'debris'][Math.floor(hashUnit(home.id + ':style')*3)];
    if (chats.length) {
      const R = REGIONS.chats.radius*1.15;
      const count = style === 'gas' ? 9 : style === 'dust' ? 110 : 55;
      for (let i = 0; i < count; i++) {
        const angle = seed()*TURN;
        const r = R*(style === 'dust' ? 0.55 + 0.45*Math.sqrt(seed()) : style === 'gas' ? 0.2 + 0.6*seed() : 0.25 + 0.85*seed());
        matter.push({ kind: style, local: [r*Math.cos(angle), chatCenter[1] + (seed() - 0.5)*0.06, r*Math.sin(angle)],
          size: style === 'gas' ? 0.22 + 0.25*seed() : style === 'debris' ? 0.6 + 1.6*seed()*seed() : 0.4 + 0.6*seed() });
      }
    }
    if (files.length) {
      const R = REGIONS.files.radius;
      for (let i = 0; i < 45; i++) {
        const p = spherePoint(i, 45, R*(0.7 + 0.4*seed()), seed()*TURN);
        matter.push({ kind: 'halo', local: [p[0], p[1]*0.3, p[2]], size: 0.3 + 0.7*seed() });
      }
    }
    home.cluster.style = style;
    home.cluster.matter = matter.map(m => ({ ...m, local: m.local.map(n => n*size) }));
    home.cluster.sectors = (home.cluster.sectors || []).map(s => ({ ...s, center: s.center.map(n => n*size), radius: s.radius*size }));
    home.cluster.lobes = lobes.map(lobe => ({ ...lobe, center: lobe.center.map(n => n*size), radius: lobe.radius*size }));
    for (const folder of folders) {
      for (const key of ['radius', 'body', 'orbit']) folder[key] *= size;
      // Enough of a node to be pointed at: a planet and its moons light up together.
      folder.node = { type: 'folder', id: 'folder:' + home.id + ':' + folder.name, title: folder.name + ' · ' + plural(folder.files.length, 'file'),
        neighbors: new Set([home, ...folder.files]), activity: new Map(), item: {}, home, folder };
    }
    home.cluster.folders = folders;
    for (const node of nodes) {
      this.shown.add(node);
      if (node.type === 'files') {
        node.moon.radius *= size;
        node.moon.body *= size;
        continue;
      }
      // The chat layer is a thin disc.
      const [x, y, z] = node.local;
      node.local = [x*size, (chatCenter[1] + (y - chatCenter[1])*0.5)*size, z*size];
    }
  }

  // A universe turns about its sun as one piece, so its regions never mix.
  turn(home, local, time) {
    const a = time*ORBIT_SPEED + TURN*hashUnit(home.id + ':phase');
    const c = Math.cos(a), s = Math.sin(a);
    const [cx, cy, cz] = home.xyz;
    return [cx + local[0]*c - local[2]*s, cy + local[1], cz + local[0]*s + local[2]*c];
  }

  placeOrbits(time) {
    for (const home of this.shown) for (const folder of home.cluster?.folders || []) {
      folder.center = orbitPoint(folder.plane, folder.orbit, folder.phase + time*folder.speed);
      folder.node.xyz = this.turn(home, folder.center, time);
    }
    for (const node of this.shown) {
      if (node.type === 'agents') node.xyz = [0.36*Math.cos(node.ring + time*ORBIT_SPEED*1.5), node.lift, 0.36*Math.sin(node.ring + time*ORBIT_SPEED*1.5)];
      if (!node.home) continue;
      const { moon } = node;
      if (moon) node.local = orbitPoint(moon.plane, moon.radius, moon.phase + time*moon.speed, moon.folder?.center);
      node.xyz = this.turn(node.home, node.local, time);
    }
  }

  // Fly to a planet and travel with it, keeping its project selected.
  visit(planet) {
    if (this.selected !== planet.home) this.focus(planet.home.id);
    this.glide = this.drift = null;
    this.visiting = planet;
    const from = { zoom:this.zoom, panX:this.panX, panY:this.panY, target:[...this.target] };
    this.jump = focusCamera(from, { zoom: this.closeTo(planet.folder), panX:0, panY:0, target:[...planet.xyz] }, this.elapsed);
    if (!this.motion) this.finishMove();
    this.requestDraw();
  }

  closeTo(folder) { return Math.min(MAX_ZOOM, Math.max(this.zoom || 1, 0.5/folder.radius)); }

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
      const label = { projects: 'Projects', sessions: 'Sessions', memories: 'Memories', files: 'Files', agents: 'AI tools' }[type];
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
    this.roll = 0;
    this.requestDraw();
  }

  resetCamera() {
    this.jump = this.glide = this.drift = this.visiting = null;
    this.roll = 0;
    Object.assign(this, this.viewOf(this.selected));
    this.yaw = -0.18;
    this.pitch = 0.55;
    this.requestDraw();
  }

  zoomBy(factor) {
    this.jump = null;
    const zoom = Math.max(0.4, Math.min(MAX_ZOOM, (this.glide?.zoom ?? this.zoom) * factor));
    if (this.gpu && this.motion) this.glide = { ...this.glide, zoom };
    else this.zoom = zoom;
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
      this.dragging = true;
      this.drift = null;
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
        if (drag.pan) this.glide = null;
        else this.drift = { yaw: (event.clientX - (drag.lastX ?? event.clientX))*0.008, pitch: -(event.clientY - (drag.lastY ?? event.clientY))*0.008, at: event.timeStamp };
        drag.lastX = event.clientX; drag.lastY = event.clientY;
        if (drag.pan) {
          this.panX = drag.panX + dx;
          this.panY = drag.panY + dy;
        } else {
          this.yaw = drag.yaw + dx * 0.008;
          this.pitch = Math.max(-PITCH, Math.min(PITCH, drag.pitch - dy * 0.008));
        }
        this.requestDraw();
        return;
      }
      const node = hit(event);
      if (node !== this.hovered) {
        this.hovered = node;
        this.requestDraw();
      }
      canvas.style.cursor = node ? 'pointer' : 'grab';
      this.tip.hidden = !node;
      if (node) {
        const activity = this.selected?.activity.get(node);
        const summary = activity || (node.type === 'files' && node.item);
        const name = node.title.length > 60 ? node.title.slice(0, 57) + '…' : node.title;
        this.tip.textContent = [name, summary && fileSummary(summary)].filter(Boolean).join(' · ');
        this.tip.style.left = Math.max(6, Math.min(this.w - this.tip.offsetWidth - 8, event.offsetX + 14)) + 'px';
        this.tip.style.top = Math.max(6, Math.min(this.h - this.tip.offsetHeight - 8, event.offsetY + 14)) + 'px';
      }
    };
    canvas.onpointerleave = () => {
      this.tip.hidden = true;
      if (this.hovered) {
        this.hovered = null;
        this.requestDraw();
      }
    };
    canvas.onpointerup = event => {
      if (drag && !drag.moved) {
        const node = hit(event);
        if (node?.type === 'folder') this.visit(node);
        else this.focus(node?.id);
      }
      // A flick keeps turning for a moment; a drag that ended still does not.
      if (this.drift && event.timeStamp - this.drift.at > 60) this.drift = null;
      drag = null;
      this.dragging = false;
    };
    canvas.onlostpointercapture = () => { drag = null; this.dragging = false; };
    canvas.onwheel = event => {
      event.preventDefault();
      const factor = Math.exp(-Math.max(-150, Math.min(150, event.deltaY)) * 0.002);
      // Zooming in dives toward the universe under the cursor, so dragging then orbits it.
      if (factor > 1 && !this.selected) {
        const near = [...this.shown].filter(n => n.type === 'projects' && n.x != null)
          .map(n => [n, Math.hypot(n.x - event.offsetX, n.y - event.offsetY)]).sort((a, b) => a[1] - b[1])[0];
        if (near && near[1] < Math.max(80, near[0].cluster.size*this.unit*1.5)) {
          const goal = this.viewOf(near[0]).target;
          if (this.gpu && this.motion) this.glide = { ...this.glide, target: goal };
          else {
            this.target = (this.target || [0, 0, 0]).map((n, k) => n + (goal[k] - n)*0.3);
            this.panX *= 0.7; this.panY *= 0.7;
          }
        }
      }
      this.zoomBy(factor);
    };
    canvas.onkeydown = event => {
      if (event.key.startsWith('Arrow')) this.jump = null;
      switch (event.key) {
        case 'ArrowLeft': this.yaw -= 0.14; break;
        case 'ArrowRight': this.yaw += 0.14; break;
        case 'ArrowUp': this.pitch = Math.min(PITCH, this.pitch + 0.14); break;
        case 'ArrowDown': this.pitch = Math.max(-PITCH, this.pitch - 0.14); break;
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
    if (this.w && this.h) this.gpu?.resize(this.w, this.h, ratio);
    this.stale = true;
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
    const [tx, ty, tz] = this.target || [0, 0, 0];
    x -= tx; y -= ty; z -= tz;
    const left = x * Math.cos(this.yaw) + z * Math.sin(this.yaw);
    const back = z * Math.cos(this.yaw) - x * Math.sin(this.yaw);
    const up = y * Math.cos(this.pitch) - back * Math.sin(this.pitch);
    const depth = back * Math.cos(this.pitch) + y * Math.sin(this.pitch);
    const scale = 3.8 / Math.max(0.25, 3.8 - depth);
    const c = Math.cos(this.roll || 0), s = Math.sin(this.roll || 0);
    return { x: this.w / 2 + this.panX + (left*c - up*s) * this.unit * scale,
      y: this.h / 2 + this.panY + (left*s + up*c) * this.unit * scale, scale, depth };
  }

  draw() {
    // While motion plays every frame is drawn anyway.
    if (this.gpu && this.running && this.worlds && !this.stale) return;
    this.stale = false;
    if (this.gpu ? !this.worlds : !this.jump || !this.worlds) this.drawScene();
    this.animate();
  }

  drawScene() {
    // The whole view turns slowly on its own, unless you are dragging it or it is flying somewhere.
    const now = this.elapsed || 0;
    if (this.motion !== false && !this.dragging && !this.jump && this.spunAt != null) {
      this.yaw += Math.max(0, Math.min(0.1, now - this.spunAt))*SPIN*(this.look?.speed ?? 1);
    }
    const step = this.spunAt == null ? 0 : Math.max(0, Math.min(0.1, now - this.spunAt));
    this.spunAt = now;
    if (this.glide) {
      const ease = 1 - Math.exp(-step*7), { zoom, target } = this.glide;
      if (zoom) this.zoom *= (zoom/this.zoom)**ease;
      if (target) {
        this.target = this.target.map((n, k) => n + (target[k] - n)*ease);
        this.panX *= 1 - ease; this.panY *= 1 - ease;
      }
      if (!zoom || Math.abs(Math.log(zoom/this.zoom)) < 0.0005) this.glide = null;
    }
    if (this.drift && !this.dragging) {
      this.yaw += this.drift.yaw*step*60;
      this.pitch = Math.max(-PITCH, Math.min(PITCH, this.pitch + this.drift.pitch*step*60));
      const slow = Math.exp(-step*3.2);
      this.drift.yaw *= slow; this.drift.pitch *= slow;
      if (Math.abs(this.drift.yaw) + Math.abs(this.drift.pitch) < 0.0002) this.drift = null;
    }
    this.orbit = (this.orbit || 0) + step*(this.look?.speed ?? 1);
    this.placeOrbits(this.orbit);
    // A selected file, session or memory is carried round its sun; the camera keeps it framed.
    const riding = this.visiting || (this.selected?.home && this.selected);
    if (riding && this.jump) this.jump.to.target = [...riding.xyz];
    else if (riding) this.target = [...riding.xyz];
    if (this.jump) {
      const { zoom, panX, panY, target, progress } = cameraAt(this.jump, this.elapsed);
      Object.assign(this, { zoom, panX, panY, target });
      this.jump.progress = progress;
      if (this.gpu) {
        // Bank into the turn, and swing round to the resting angle in the opening shot.
        const across = this.jump.to.target[0]*Math.cos(this.yaw) + this.jump.to.target[2]*Math.sin(this.yaw)
          - this.jump.from.target[0]*Math.cos(this.yaw) - this.jump.from.target[2]*Math.sin(this.yaw);
        this.jump.bank ??= Math.max(-1, Math.min(1, across*1.6));
        this.roll = 0.11*this.jump.bank*Math.sin(Math.PI*progress);
        if (this.jump.opening) { this.yaw = -1.1 + 0.92*progress; this.pitch = 0.3 + 0.25*progress; }
      }
      if (progress === 1) { this.jump = null; this.roll = 0; }
    }
    // As in Obsidian's graph: hovering or selecting a node lights it and its neighbours.
    const lit = this.hovered || this.selected;
    this.focusSet = lit && new Set([lit, ...lit.neighbors]);
    if (lit?.type === 'agents') for (const session of lit.neighbors) for (const n of session.neighbors) if (n.type === 'memories') this.focusSet.add(n);
    const ctx = this.canvas.getContext('2d');
    ctx.clearRect(0, 0, this.w, this.h);
    this.unit = Math.min(this.w * 0.445, this.h * 0.415) * this.zoom;
    // How much of each universe to reveal: 0 is the clustered overview, 1 a close-up.
    this.closeness = Math.max(0, Math.min(1, (this.zoom - 1.2)/1.6));
    this.targets = [];
    this.trails = [];
    this.worlds = [];
    this.overlay.getContext('2d').clearRect(0, 0, this.w, this.h);
    if (!this.shown.size) return;
    // What the View panel hides is left out, except whatever is selected.
    const nodes = [];
    for (const node of this.shown) {
      node.off = node !== this.selected && this.hides(this.layerOf(node));
      if (!node.off) nodes.push(node);
    }
    for (const node of nodes) {
      Object.assign(node, this.project(node.xyz));
      // Size follows connections, so busy files and sessions stand out.
      node.r = node.radius * node.scale * Math.sqrt(this.zoom) * (1 + Math.min(1.35, 0.46*Math.log2(node.neighbors.size || 1)));
      node.r = Math.min(node.r, 13);
      if (node === this.selected) node.r *= 1.5;
      node.dim = this.matches && !this.matches.has(node) && node !== this.selected;
      node.faint = this.focusSet && !this.focusSet.has(node);
      node.fade = 1;
      if (node.type === 'core') node.r = Math.max(16, Math.min(46, this.unit*0.05));
      if (node.type === 'projects') {
        const size = Math.min(0.12, (node.cluster?.size || 0.2) * 0.3) * Math.min(2.2, 1 + 0.12*Math.log2(1 + node.neighbors.size));
        node.r = Math.max(10, Math.min(72, this.unit * size * node.scale));
        this.worlds.push(node);
      }
    }
    if (this.gpu) return this.drawSpace(ctx, nodes, step);
    this.drawNetwork(ctx, nodes);
    for (const edge of this.connections) {
      const { a, b, link } = edge;
      if (a.off || b.off || this.hides('links')) continue;
      const fade = Math.min(a.fade,b.fade);
      const dim = this.eventFilter ? !link[this.eventFilter] || (!this.matches.has(a) && !this.matches.has(b))
        : this.matches && !this.matches.has(a) && !this.matches.has(b);
      const lit = this.focusSet && (a === this.hovered || b === this.hovered || a === this.selected || b === this.selected);
      const owned = a.type === 'projects' && b.type === 'files' && b !== this.hovered;
      // A chat's lines to the files it changed or read stay faintly visible, edits a little brighter.
      const touch = (a.type === 'sessions' && b.type === 'files') || (a.type === 'files' && b.type === 'sessions');
      const trace = touch && !dim ? (link.edits ? 0.3 : 0.17) : 0;
      // Einstein–Rosen bridges: HoloCore to every universe and every AI tool, and each AI tool to its chats.
      const spine = a.type === 'core' || b.type === 'core';
      const tool = a.type === 'agents' || b.type === 'agents';
      // Each kind of link has its own line: HoloCore to its homes a fine straight thread, an AI tool to
      // its chats a dotted line that carries flow. Tubes are kept for worlds that are really connected.
      if ((spine || tool) && !dim) {
        edge.path = [{ x:a.x, y:a.y }, { x:b.x, y:b.y }];
        edge.length = Math.hypot(b.x - a.x, b.y - a.y);
        const gradient = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
        gradient.addColorStop(0, a.color);
        gradient.addColorStop(1, b.color);
        ctx.strokeStyle = gradient;
        const quiet = this.focusSet && !lit ? 0.25 : 1;
        ctx.globalAlpha = fade*quiet*(lit ? 0.75 : spine ? 0.09 : 0.3);
        ctx.lineWidth = spine ? 0.7 : 0.9;
        if (tool) ctx.setLineDash([1.5, 4]);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        ctx.setLineDash([]);
        if (tool && (!this.focusSet || lit)) this.trails.push(edge);
        continue;
      }
      // Zoomed out, links are plain light threads, as in a graph view; zoomed in they become coloured, curved routes.
      if (this.closeness < 0.4 && !lit) {
        const p = a, q = b;
        edge.path = [{ x:p.x, y:p.y }, { x:q.x, y:q.y }];
        edge.length = Math.hypot(q.x-p.x, q.y-p.y);
        ctx.strokeStyle = link.failed ? '#ff8679' : a.type === 'agents' ? '#e9e4ff' : '#9fc1dd';
        ctx.globalAlpha = fade*Math.max(trace, dim ? 0.04 : this.focusSet ? 0.05 : a.type === 'agents' ? 0.3 : owned ? 0.13 : 0.22);
        ctx.lineWidth = 0.6;
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
        if (!dim && !owned && fade > 0.5 && !this.focusSet) this.trails.push(edge);
        continue;
      }
      const gradient = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
      gradient.addColorStop(0, a.color);
      gradient.addColorStop(1, link.failed ? '#ff8679' : b.color);
      ctx.strokeStyle = gradient;
      const steps = this.connections.length > 150 ? 20 : 48;
      Object.assign(edge, traceRoute(edge, p => this.project(p), steps));
      edge.bridge = edge.primary && edge.length > 104;
      const depth = Math.max(0.22, Math.min(0.77, 0.51+0.23*b.depth));
      // Tubes only on highlighted links, so they mark what you are looking at instead of filling the sky.
      // The orbit already shows which project owns a file, so that line stays faint unless hovered.
      ctx.globalAlpha = fade*Math.max(trace, dim ? 0.055 : owned ? 0.1 : lit ? 0.9 : this.focusSet ? 0.08 : depth);
      ctx.lineWidth = link.edits ? 1.65 : a.type === 'projects' ? 1.1 : 0.85;
      if (link.reads && !link.edits) ctx.setLineDash([4, 4]);
      ctx.beginPath();
      for (const p of edge.path) ctx.lineTo(p.x,p.y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (!dim && !owned && fade > 0.5 && (!this.focusSet || lit)) this.trails.push(edge);
    }
    this.drawWormholes(ctx);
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

  // The sun texture recoloured to a project's temperature, cached per colour.
  tinted(color) {
    this.tints ||= new Map();
    if (!this.tints.has(color)) {
      const base = this.texture('sun');
      const canvas = this.root.ownerDocument.createElement('canvas');
      canvas.width = base.width;
      canvas.height = base.height;
      const c = canvas.getContext('2d');
      c.drawImage(base, 0, 0);
      c.globalCompositeOperation = 'color';
      c.fillStyle = color;
      c.fillRect(0, 0, canvas.width, canvas.height);
      c.globalCompositeOperation = 'destination-in';
      c.drawImage(base, 0, 0);
      this.tints.set(color, canvas);
    }
    return this.tints.get(color);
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
    const hub = node.type === 'projects';
    // Files no session touched are present but quiet: they come from the Code Map, not from activity.
    const quiet = node.item?.mapped && node !== this.selected ? 0.45 : 1;
    ctx.globalAlpha = node.fade*quiet*(node.dim ? 0.14 : node.faint ? 0.13 : Math.min(1, node.scale));
    if (node === this.selected) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.arc(x, y, (hub ? r*0.55 : r) + 5, 0, TURN); ctx.stroke();
    }
    if (node.type === 'core') {
      // HoloCore: a white-hot core that every universe and AI tool is bridged to.
      const pulse = 1 + 0.04*Math.sin((this.elapsed || 0)*0.5);
      this.glow(ctx,x,y,r*3.2*pulse,'#7fe8ff',0.22);
      this.glow(ctx,x,y,r*1.6,'#dffbff',0.6);
      ctx.drawImage(this.tinted('#bff4ff'), x-r*0.55,y-r*0.55,r*1.1,r*1.1);
      this.glow(ctx,x,y,r*0.9,'#ffffff',0.85);
      ctx.strokeStyle = '#bff4ff';
      ctx.lineWidth = 1;
      ctx.globalAlpha *= 0.5;
      for (const tilt of [0.28, -0.28]) {
        ctx.beginPath(); ctx.ellipse(x, y, r*1.5*pulse, r*0.42, tilt, 0, TURN); ctx.stroke();
      }
    } else if (hub) {
      const radius = r*0.4;
      const heat = node.glowing ?? 1;
      this.glow(ctx,x,y,r*2.2,color,0.25*heat);
      this.glow(ctx,x,y,r*1.1,color,0.6*heat);
      ctx.drawImage(node.sun ? this.tinted(color) : this.texture('moon'), x-radius,y-radius,2*radius,2*radius);
      if (node.sun) {
        this.glow(ctx,x,y,r*0.7,'#fffaf0',0.4);
        ctx.save();
        ctx.translate(x,y);
        ctx.scale(1,0.013);
        this.glow(ctx,0,0,r*2.6,color,0.3);
        ctx.restore();
      }
    } else {
      if (node.type === 'files' && node.neighbors.size > 2 && !node.faint) {
        this.glow(ctx,x,y,r*2.2,color,0.15);
        ctx.save();
        ctx.translate(x,y);
        ctx.rotate(-0.18);
        ctx.scale(1,0.055);
        this.glow(ctx,0,0,r*3.6,'#bbfff3',0.3);
        ctx.restore();
      }
      if (this.closeness < 0.4 && node !== this.hovered && node !== this.selected && node.type !== 'agents') {
        // From afar a node is a plain point of light.
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.arc(x, y, Math.max(1.1, r*0.36), 0, TURN); ctx.fill();
      } else this.star(ctx, x, y, r*0.5, color);
    }
    this.aim(node);
  }

  aim(node) {
    const { x, y, r } = node, size = Math.max(node.type === 'files' ? 5 : 9, node.type === 'projects' || node.type === 'core' ? r*0.65 : r);
    this.targets.push({ node, left: x - size, right: x + size, top: y - size, bottom: y + size });
  }

  labelNodes(ctx, nodes) {
    if (this.names === 'off') return;
    const priority = node => node === this.selected ? 20 : node.type === 'core' ? 15 : node.type === 'agents' ? 14 : node.type === 'projects' ? 10 + (node.cluster?.mass || 0) : node.depth;
    nodes.sort((a, b) => priority(b) - priority(a));
    let room = this.names === 'all' ? 160 : 70;
    const near = this.targets.filter(t => t.right > 0 && t.left < this.w && t.bottom > 0 && t.top < this.h);
    // Boxes are filed by screen cell, so each name is checked only against its neighbourhood.
    const cells = new Map(), CELL = 64;
    const visit = (box, found) => {
      for (let i = Math.floor((box.left - 2)/CELL); i <= Math.floor((box.right + 2)/CELL); i++) {
        for (let j = Math.floor((box.top - 2)/CELL); j <= Math.floor((box.bottom + 2)/CELL); j++) {
          if (found(i*1000 + j)) return true;
        }
      }
      return false;
    };
    const occupy = box => visit(box, key => { if (cells.has(key)) cells.get(key).push(box); else cells.set(key, [box]); });
    for (const box of [...near, ...this.regions || [], { left: 0, top: 0, right: this.w * 0.69, bottom: 84 }]) occupy(box);
    ctx.textBaseline = 'middle';
    // In the overview names keep their distance, the biggest projects first; the rest appear closer in.
    const margin = this.names === 'auto' && this.closeness < 0.3 ? 13 : 2;
    for (const node of nodes) {
      const seen = node.seen || 0;
      node.seen = 0;
      if (room < 1) continue;
      if (node.moon && node !== this.selected && node !== this.hovered
        && (node.moon.folder ? node.moon.folder.radius*this.unit*node.scale < 90 : this.zoom < 6)) continue;
      if (node.faint || node.dim || node.fade < 0.5 || node.x < 0 || node.x > this.w || node.y < 0 || node.y > this.h) continue;
      const tool = node.type === 'agents', hub = node === this.selected || node.type === 'projects' || node.type === 'core' || tool;
      // Outside a selection only what is lit gets a name, so a close-up is not crowded by its neighbours.
      if (!hub && node.type !== 'agents' && this.names !== 'all'
        && (this.focusSet ? !this.focusSet.has(node) : !this.matches && this.closeness < 0.6)) continue;
      room--;
      ctx.font = (tool ? '700 15px' : hub ? '600 12px' : '400 11px') + ' "Segoe UI", sans-serif';
      const max = Math.min(this.w * 0.42, hub ? 170 : 130);
      let label = node.cut?.max === max ? node.cut.label : node.title;
      if (ctx.measureText(label).width > max) {
        label = label.slice(0, 40);
        while (label.length && ctx.measureText(label + '…').width > max) label = label.slice(0, -1);
        label += '…';
      }
      node.cut = { max, label };
      const width = ctx.measureText(label).width + 14;
      const gap = node.r * (hub ? 0.83 : 1) + 6;
      const { x, y } = node;
      const slots = [[x - width/2, y + gap], [x - width/2, y - gap - 22], [x + gap, y - 11], [x - gap - width, y - 11]];
      // Keep last frame's side while it fits, so names do not hop about as the map turns.
      const order = [...new Set([node.slot || 0, 0, 1, 2, 3])];
      for (const slot of order) {
        const [left, top] = slots[slot];
        const right = left + width, bottom = top + 22;
        if (left < 4 || right > this.w - 4 || top < 4 || bottom > this.h - 55) continue;
        const near = box => {
          const gap = box.label ? margin : 2;
          return box.node !== node && left < box.right + gap && right > box.left - gap
            && top < box.bottom + gap/2 && bottom > box.top - gap/2 && (!hub || !box.node || box.label);
        };
        if (visit({ left: left - margin, top: top - margin, right: right + margin, bottom: bottom + margin }, key => cells.get(key)?.some(near))) continue;
        // Plain text with a dark outline, as in a graph view, rather than a box.
        ctx.fillStyle = hub ? mixHex(node.color, '#ffffff', 0.55) : '#cfdde9';
        node.slot = slot;
        node.seen = this.motion ? Math.min(1, seen + 0.06) : 1;
        ctx.globalAlpha = 0.92*node.seen;
        ctx.strokeStyle = '#000000b0';
        ctx.lineWidth = 3;
        ctx.lineJoin = 'round';
        ctx.strokeText(label, left + 7, top + 11);
        ctx.fillText(label, left + 7, top + 11);
        ctx.globalAlpha = 1;
        const box = { left, top, right, bottom, node, label: true };
        occupy(box);
        this.targets.unshift(box);
        break;
      }
    }
  }

  // Einstein–Rosen bridges between worlds an AI tool worked in, sun to sun.
  drawWormholes(ctx) {
    if (this.hides('wormholes')) return;
    for (const hole of this.wormholes || []) {
      const { a, b } = hole;
      if (!this.shown.has(a) || !this.shown.has(b) || a.dim || b.dim) continue;
      const lit = !this.focusSet || this.focusSet.has(a) || this.focusSet.has(b)
        || [...this.focusSet].some(n => n.type === 'agents' && hole.tools.includes(n.item.agent));
      Object.assign(hole, traceRoute(hole, p => this.project(p), 40));
      hole.bridge = true;
      this.drawBridge(ctx, hole, lit ? 0.8 : 0.15);
      const gradient = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
      gradient.addColorStop(0, a.color);
      gradient.addColorStop(1, b.color);
      ctx.strokeStyle = gradient;
      ctx.globalAlpha = lit ? 0.55 : 0.1;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      for (const p of hole.path) ctx.lineTo(p.x, p.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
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

  // Close up, each universe shows its order: a boundary round the files region and round the
  // chats region, and a faint halo for every folder.
  drawNetwork(ctx, nodes) {
    ctx.save();
    // The orb: one faint sphere of light holding every universe round HoloCore.
    const core = this.nodes.get(CORE);
    if (core && this.shown.has(core) && this.extent) {
      ctx.globalAlpha = 1;
      this.glow(ctx, core.x, core.y, this.extent*this.unit*1.15, '#2d6f9c', 0.1*(1 - 0.7*this.closeness));
    }
    for (const home of nodes) {
      const cluster = home.cluster;
      if (!cluster?.lobes || home.dim) continue;
      const lit = !this.focusSet || this.focusSet.has(home);
      // Each universe is a nebula in its own colour.
      const centre = this.project(home.xyz);
      ctx.globalAlpha = 1;
      this.glow(ctx, centre.x, centre.y, cluster.size*this.unit*1.35, home.color,
        (lit ? 0.1 : 0.03)*(0.45 + 0.55*(home.glowing ?? 1))*(1 - 0.6*this.closeness));
      // The folder mesh: faint constellation lines between neighbouring files, as in a graph view.
      // Loose matter: a gas cloud, dust ring or debris field where the chats lie, and a dust halo at the edge.
      const time = this.orbit || 0;
      const gas = mixHex(home.color, '#54dfff', 0.45);
      const grain = Math.max(0.8, Math.sqrt(this.zoom));
      for (const m of !this.hides('clouds') && cluster.matter || []) {
        const p = this.project(this.turn(home, m.local, time));
        if (p.x < -60 || p.x > this.w + 60 || p.y < -60 || p.y > this.h + 60) continue;
        if (m.kind === 'gas') {
          ctx.globalAlpha = 1;
          this.glow(ctx, p.x, p.y, m.size*cluster.size*this.unit, gas, lit ? 0.09 : 0.03);
          continue;
        }
        ctx.globalAlpha = (lit ? 1 : 0.35)*(m.kind === 'debris' ? 0.6 : m.kind === 'halo' ? 0.3 : 0.45);
        ctx.fillStyle = m.kind === 'debris' ? '#c2b8aa' : m.kind === 'dust' ? gas : home.color;
        const s = m.size*grain*(m.kind === 'debris' ? 1.4 : 1);
        if (m.kind === 'debris') { ctx.beginPath(); ctx.ellipse(p.x, p.y, s, s*0.7, m.size*3, 0, TURN); ctx.fill(); }
        else ctx.fillRect(p.x - s/2, p.y - s/2, s, s);
      }
      this.labelRegions(ctx, home, lit);
      if (this.closeness < 0.5) continue;
      for (const folder of cluster.folders) {
        const p = this.project(this.turn(home, folder.center, this.orbit || 0));
        ctx.globalAlpha = (lit ? 0.35 : 0.1)*(this.closeness - 0.5);
        this.glow(ctx, p.x, p.y, folder.radius*this.unit*p.scale*1.3, '#2fd8a8', 0.5);
      }
    }
    ctx.restore();
  }

  // Close up, the AI tool clusters and folders of the universe in view are named.
  labelRegions(ctx, home, lit) {
    const { cluster } = home, taken = this.regions ||= [];
    // The first name to claim a spot keeps it; the rest wait until zooming in makes room.
    const write = (text, x, y) => {
      const half = ctx.measureText(text).width/2 + 4;
      const box = { left: x - half, right: x + half, top: y - 9, bottom: y + 9, label: true };
      if (taken.some(b => box.left < b.right && box.right > b.left && box.top < b.bottom && box.bottom > b.top)) return;
      taken.push(box);
      ctx.fillText(text, x, y);
    };
    {
      const chats = cluster.lobes.find(lobe => lobe.kind === 'chats');
      if (chats && lit && this.closeness > 0.55) {
        ctx.font = '600 11px "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        for (const sector of cluster.sectors || []) {
          // Each AI tool's cluster is named just beneath it, while anything of it shows.
          if (this.hides('memories') && (sector.agent === 'project' || (this.hides('agents') && this.hides('sessions')))) continue;
          const p = this.project(this.turn(home, [sector.center[0], sector.center[1] + sector.radius*0.9, sector.center[2]], this.orbit || 0));
          ctx.globalAlpha = Math.min(1, (this.closeness - 0.55)*3)*0.85;
          ctx.fillStyle = '#d9f6ff';
          write(sector.agent === 'project' ? 'Project memories' : AGENTS[sector.agent] || sector.agent, p.x, p.y + 12);
        }
        ctx.textAlign = 'start';
      }
      if (this.hides('planets')) return;
      for (const folder of [...cluster.folders].sort((a, b) => b.radius - a.radius)) {
        const p = this.project(this.turn(home, folder.center, this.orbit || 0));
        const r = folder.radius*this.unit*p.scale;
        if (lit && this.closeness > 0.7 && r > 14) {
          ctx.globalAlpha = Math.min(1, (this.closeness - 0.7)*3)*0.8;
          ctx.font = '500 11px "Segoe UI", sans-serif';
          ctx.fillStyle = '#9ff5da';
          ctx.textAlign = 'center';
          write(folder.name, p.x, p.y + folder.body*this.unit*p.scale + 13);
          ctx.textAlign = 'start';
        }
      }
    }
  }

  flyParticle({ a, b, path, length }, t, color, alpha, arrival) {
    const { gpu } = this, c = linear(color), white = [1, 0.96, 0.9], fresh = arrival !== null;
    const point = at => ({ ...along(path, at), depth: a.depth + (b.depth - a.depth)*at + 0.02 });
    const span = Math.min(0.45, (fresh ? 150 : 70)/length), pieces = 7;
    for (let i = 0; i < pieces; i++) {
      const t0 = Math.max(0, t - span*(1 - i/pieces)), t1 = Math.max(0, t - span*(1 - (i + 1)/pieces));
      if (t1 > t0) gpu.line(point(t0), point(t1), fresh ? 2.6 : 1.3, c, c, alpha*(i/pieces)**2*(fresh ? 2.6 : 0.9), alpha*((i + 1)/pieces)**2*(fresh ? 2.6 : 0.9));
    }
    const head = point(t);
    gpu.sprite(head, fresh ? 15 : 6, fresh ? white : c, alpha*(fresh ? 3 : 1.3));
    if (!fresh) return;
    gpu.sprite(head, 34, c, alpha*0.9, 3);
    gpu.sprite(a, Math.max(26, a.r*2.4), c, 0.8*Math.max(0, 1 - t*2.2), 3);
    if (arrival > 0) {
      // What just changed flares: a flash, then two rings running outward.
      const p = { ...b, depth: b.depth + 0.03 }, fade = Math.max(0, 1 - arrival/0.85);
      gpu.sprite(p, 60 + 90*arrival, c, 2.4*fade*fade, 3);
      gpu.sprite(p, b.r + 70*arrival, c, 1.6*fade, 1);
      gpu.sprite(p, b.r + 38*arrival, white, 0.9*fade, 1);
    }
  }

  // Hands the scene to the graphics card: gas, suns, worlds, ships, links and light.
  drawSpace(ctx, nodes, step) {
    const { gpu, unit, closeness: close, look } = this, clock = this.elapsed || 0, time = this.orbit || 0;
    gpu.begin();
    const ease = this.motion && step ? 1 - Math.exp(-step*6) : this.running ? 0 : 1;
    const since = this.introAt ? clock - this.introAt : 99;
    const order = [...this.worlds].sort((a, b) => Math.hypot(...a.xyz) - Math.hypot(...b.xyz));
    order.forEach((home, i) => {
      const age = since - 0.7 - i*Math.min(0.12, 3.2/order.length);
      home.lit = Math.max(0, Math.min(1, age/0.9));
      home.flare = age > 0 && age < 2.4 ? 2.4*Math.exp(-(((age - 0.35)/0.32)**2)) : 0;
    });
    const early = Math.max(0, Math.min(1, since/1.2));
    this.regions = [];
    for (const node of nodes) {
      node.fade = node.home ? node.home.lit : node.type === 'projects' ? node.lit : early;
      const goal = node.dim ? 0.12 : node.faint ? 0.16
        : node.type === 'core' && this.selected && this.selected !== node ? 0.3 : 1;
      node.vis = node.vis == null ? goal : node.vis + (goal - node.vis)*ease;
      node.shine = node.vis*node.fade;
    }
    const inView = (p, r) => p.x > -r && p.x < this.w + r && p.y > -r && p.y < this.h + r;
    const lightOf = node => {
      const from = node.home || this.nodes.get(CORE);
      const d = [from.x - node.x, from.y - node.y, (from.depth - node.depth)*unit];
      const n = Math.hypot(...d) || 1;
      return d.map(v => v/n);
    };

    for (const home of this.worlds) {
      const { cluster } = home, reach = cluster.size*unit*home.scale;
      if (home.shine < 0.01 || !inView(home, reach*3.2)) continue;
      const c = linear(home.color), heat = home.glowing ?? 0.6, seed = home.seed ??= hashUnit(home.id);
      if (!this.hides('clouds')) {
        gpu.clouds.push(home.x, home.y, home.depth, reach*1.75, c[0], c[1], c[2], home.shine*(0.13 + 0.17*heat)*(1 - 0.55*close),
          seed, 0.86, this.yaw*0.35 + seed*TURN, 0);
        if (cluster.style === 'gas' && cluster.sectors.length) {
          const p = this.project(this.turn(home, [0, REGIONS.chats.drop*cluster.size, 0], time));
          gpu.clouds.push(p.x, p.y, p.depth, reach*1.05, c[0]*0.5, c[1]*0.7 + 0.1, c[2]*0.7 + 0.16, home.shine*0.2*(1 - 0.4*close),
            seed + 0.37, 0.55, seed*TURN, 0);
        }
      }
      // Loose matter: tumbling rock, ringed dust and the halo at a universe's edge.
      const grain = Math.max(0.8, Math.sqrt(this.zoom)*home.scale);
      for (const m of !this.hides('clouds') && cluster.matter || []) {
        if (m.kind === 'gas') continue;
        const p = this.project(this.turn(home, m.local, time*(m.kind === 'halo' ? 1 : 2.2)));
        if (!inView(p, 10)) continue;
        if (m.kind === 'debris') gpu.sprite(p, m.size*grain*2, [0.36, 0.31, 0.27], home.shine*0.75, 2, m.size);
        else gpu.sprite(p, m.size*grain*2.6, c, home.shine*(m.kind === 'halo' ? 0.2 : 0.42));
      }
      this.drawPlanets(home, c, time, inView, lightOf);
      const base = home.r*0.44*(0.85 + 0.4*seed)*look.size;
      const kind = home.sun ? 0 : 2 + Math.floor(seed*3);
      if (!home.sun) gpu.bodies.push(home.x, home.y, home.depth, base, c[0], c[1], c[2], 1, seed, kind, home.shine, (seed - 0.5)*1.1, ...lightOf(home), seed > 0.3 ? 1 : 0);
      else {
        const { type, color, grow } = home.star, hue = linear(color), size = base*grow*0.86;
        const fire = Math.min(1.6, 0.26 + 0.34*heat*(type === 'giant' ? 0.4 : 1) + home.flare);
        if (type === 'double') {
          // Two stars circling the point between them, the second smaller and cooler.
          const angle = time*0.12 + seed*TURN, gap = size*1.25/unit/home.scale;
          [[0.42, 0.78, hue], [-0.58, 0.55, linear('#ffc98a')]].forEach(([side, part, tone], i) => {
            const p = this.project([home.xyz[0] + gap*side*2*Math.cos(angle), home.xyz[1], home.xyz[2] + gap*side*2*Math.sin(angle)]);
            gpu.bodies.push(p.x, p.y, p.depth, size*part, tone[0], tone[1], tone[2], fire*(i ? 0.8 : 1), seed + i*0.37, 0, home.shine, 0, 0, 0, 1, 0);
          });
        } else gpu.bodies.push(home.x, home.y, home.depth, size, hue[0], hue[1], hue[2], fire, seed, 0, home.shine, 0, 0, 0, 1, 0);
        if (home.star.live) gpu.sprite({ x: home.x, y: home.y, depth: home.depth - 0.01 }, size*7, hue, home.shine*1.5, 6, seed);
      }
      // Each AI tool keeps a mothership at the heart of its chats here.
      for (const sector of cluster.sectors) {
        if (sector.agent === 'project' || this.hides('agents')) continue;
        const p = this.project(this.turn(home, sector.center, time)), r = Math.max(8, sector.radius*unit*p.scale*1.05)*look.size;
        if (r < 3 || !inView(p, r)) continue;
        const hue = linear(this.hullOf(sector.agent).color);
        gpu.ships.push(p.x, p.y, p.depth, r, hue[0], hue[1], hue[2], 0.9, seed, this.hullOf(sector.agent).hull, home.shine, this.headingOf(home, time), ...lightOf({ ...p, home }), 1);
      }
    }

    const core = this.nodes.get(CORE);
    if (core && this.shown.has(core)) {
      core.r = Math.max(20, Math.min(76, unit*0.056));
      const c = linear(core.color);
      gpu.bodies.push(core.x, core.y, core.depth, core.r*0.42, c[0], c[1], c[2], 1, 0.5, 1, early, 0, 0, 0, 1, 0);
    }

    for (const node of nodes) {
      const { type, r } = node;
      if (type === 'projects' || type === 'core' || node.shine < 0.01 || !inView(node, 60)) continue;
      const c = linear(node.color), seed = node.seed ??= hashUnit(node.id), quiet = node.item.mapped && node !== this.selected ? 0.5 : 1;
      if (type === 'agents') {
        const { hull, color } = this.hullOf(node.item.agent), size = Math.max(26, Math.min(130, unit*0.085*node.scale))*look.size;
        const hue = linear(color);
        node.r = size;
        gpu.ships.push(node.x, node.y, node.depth, size, hue[0], hue[1], hue[2], 1, seed, hull, node.shine, time*0.05 + seed*TURN, ...lightOf(node), 1);
        const behind = { x: node.x, y: node.y, depth: node.depth - 0.03 };
        gpu.sprite(behind, size*2.5, hue, node.shine*0.3, 5, seed);
        gpu.sprite(behind, size*1.9, hue, node.shine*0.22, 3);
        gpu.sprite(behind, size*1.32, hue, node.shine*0.5, 1);
      } else if (type === 'sessions') {
        const { color } = this.hullOf(node.item.agent), hue = linear(color), size = Math.max(5, r*1.55)*look.size;
        const heading = this.headingOf(node.home, time);
        if (size > 5.5) gpu.ships.push(node.x, node.y, node.depth, size, hue[0], hue[1], hue[2], 1, seed, 3, node.shine, heading, ...lightOf(node), 1);
        else gpu.sprite(node, 5, hue, node.shine*1.1);
        // Engine light trailing behind each craft.
        const back = size*0.7/(unit*node.scale), tail = [node.xyz[0] - Math.sin(heading)*back, node.xyz[1], node.xyz[2] - Math.cos(heading)*back];
        const from = this.project(tail), to = this.project([tail[0] - Math.sin(heading)*back*3.4, tail[1], tail[2] - Math.cos(heading)*back*3.4]);
        gpu.line(from, to, Math.max(0.9, size*0.13), hue, hue, node.shine*1.1, 0);
        gpu.sprite(from, size*0.75, hue, node.shine*0.9, 3);
      } else if (type === 'memories') {
        const size = Math.max(2.5, r*0.85)*look.size;
        if (size > 4) gpu.ships.push(node.x, node.y, node.depth, size, c[0], c[1], c[2], 1, seed, 4, node.shine, seed*TURN, ...lightOf(node), 1);
        else gpu.sprite(node, 4, c, node.shine*0.9);
        gpu.sprite(node, size*2.2, c, node.shine*0.12, 3);
      } else {
        // A file circles its folder's planet as the object its type makes it (see objectOf). Ones an AI
        // has worked on are lit and tinted, failed ones are molten, and the rest are dull.
        const { moon } = node, busy = Math.min(1, Math.log2(1 + node.neighbors.size)/4), chosen = node === this.selected || node === this.hovered;
        const size = Math.max(moon.body*unit*node.scale*(0.13 + 0.08*seed + 0.12*busy)*look.size, chosen ? 4 : 0);
        // Another project's moons, behind the selected one, are only faint points of light.
        const bright = node.item.mapped ? 0.55 : 1, solid = node.vis < 0.4 ? 0 : Math.max(0, Math.min(1, (size - 1.6)/1.2));
        node.r = size;
        if (solid < 1) gpu.sprite(node, Math.min(8, Math.max(node.item.mapped ? 2.6 : 3.6, size*2.4)), c, node.shine*bright*(1 - solid));
        const what = node.object ??= objectOf(node.item), dull = node.item.mapped;
        const tint = dull ? [0.3, 0.31, 0.34] : this.tintOf(node, seed);
        if (what === 'comet' && node.vis > 0.4 && size > 1) {
          // A comet's tail streams away from its sun.
          const [lx, ly] = lightOf(node), long = Math.max(7, size*6);
          const head = { x: node.x, y: node.y, depth: node.depth - 0.001 }, end = { x: node.x - lx*long, y: node.y - ly*long, depth: node.depth - 0.001 };
          gpu.line(head, end, Math.max(1, size*0.9), [0.5, 0.85, 1], c, node.shine*(dull ? 0.3 : 0.75), 0);
          gpu.sprite(head, size*2.4, [0.55, 0.88, 1], node.shine*(dull ? 0.2 : 0.5), 3);
        }
        if (solid <= 0) continue;
        if (node.item.failed) gpu.bodies.push(node.x, node.y, node.depth, size, tint[0], tint[1], tint[2], 1.5, seed, 5, node.shine*solid, 0, ...lightOf(node), 0);
        else if (what === 'satellite') {
          const lamp = dull ? [0.25, 0.4, 0.5] : [0.3, 0.95, 1];
          gpu.ships.push(node.x, node.y, node.depth, size*1.75, lamp[0], lamp[1], lamp[2], dull ? 0.8 : 1.5, seed, 5, node.shine*solid, seed*TURN, ...lightOf(node), 1);
        } else if (what === 'asteroid') gpu.sprite(node, size*1.2, dull ? [0.4, 0.36, 0.33] : tint, node.shine*solid, 2, seed);
        else gpu.bodies.push(node.x, node.y, node.depth, what === 'comet' ? size*0.55 : size*1.1, tint[0], tint[1], tint[2], dull ? 1 : 1.5, seed,
          what === 'comet' || (!dull && seed > 0.5) ? 3 : 2, node.shine*solid, (seed*7 % 1 - 0.5)*1.6, ...lightOf(node), 0);
      }
    }
    for (const node of nodes) this.aim(node);
    this.linkSpace(nodes, inView);
    this.trails.forEach((edge, i) => this.drawSignal(null, edge, clock, i));
    this.markSpace(time);

    // Names go on the 2D layer above.
    nodes.sort((a, b) => a.depth - b.depth);
    this.targets.sort((a, b) => b.node.depth - a.node.depth);
    const passage = this.jump?.hole ? Math.max(0, Math.sin(Math.PI*Math.min(1, Math.max(0, (clock - this.jump.start)/this.jump.duration*1.25 - 0.1)))) : 0;
    if (passage < 0.25 && !this.jump?.opening) {
      for (const home of this.worlds) {
        if ((!this.focusSet || this.focusSet.has(home)) && !home.dim && inView(home, home.cluster.size*unit*2.5)) this.labelRegions(ctx, home, true);
      }
      ctx.globalAlpha = 1;
      this.labelNodes(ctx, nodes);
    }

    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    const cr = Math.cos(this.roll || 0), sr = Math.sin(this.roll || 0);
    const column = (left, up, depth) => [left*cr - up*sr, left*sr + up*cr, depth];
    const view = [...column(cy, sy*sp, -sy*cp), ...column(0, cp, sp), ...column(sy, -cy*sp, cy*cp)];
    const speed = this.jump ? Math.sin(Math.PI*this.jump.progress)*(this.jump.opening ? 5 : 11) : 0;
    gpu.render({
      time: clock, light: look.light, glow: look.glow, view, camera: [...this.target, this.zoom], pan: [this.panX, this.panY],
      focal: Math.max(this.w, this.h)*0.72, stretch: speed, fade: 0.35 + 0.65*early,
      mass: core ? [core.x, core.y, core.r*0.42*early] : [0, 0, 0], axis: view.slice(3, 6),
      tunnel: passage > 0.01 && { amount: passage, progress: this.jump.progress, from: linear(this.jump.colors[0]), to: linear(this.jump.colors[1]) },
    });
  }

  // The folders of a project: planets lit by its sun, on orbits drawn as fine lines.
  drawPlanets(home, color, time, inView, lightOf) {
    const { gpu, unit, closeness: close } = this, { folders, size } = home.cluster, wide = size*unit*home.scale;
    const own = this.selected === home || this.selected?.home === home;
    // Thousands of short lines a frame: turn and view each circle's centre and axes once, as turn()
    // and project() would, then only the perspective is left to do per point.
    const a = time*ORBIT_SPEED + TURN*(home.turned ??= hashUnit(home.id + ':phase'));
    const ca = Math.cos(a), sa = Math.sin(a), cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch), cr = Math.cos(this.roll || 0), sr = Math.sin(this.roll || 0);
    const see = (x, y, z) => {
      const back = z*cy - x*sy, left = x*cy + z*sy, up = y*cp - back*sp;
      return [left*cr - up*sr, left*sr + up*cr, back*cp + y*sp];
    };
    const swing = ([x, y, z]) => see(x*ca - z*sa, y, x*sa + z*ca);
    const sun = see(...home.xyz.map((n, k) => n - this.target[k]));
    const trace = (plane, radius, center, steps, alpha) => {
      const u = swing(plane.u), v = swing(plane.v), c = swing(center).map((n, k) => n + sun[k]);
      let from = { x: 0, y: 0, depth: 0 }, to = { x: 0, y: 0, depth: 0 };
      for (let i = 0; i <= steps; i++) {
        const p = radius*Math.cos(TURN*i/steps), q = radius*Math.sin(TURN*i/steps);
        to.depth = c[2] + u[2]*p + v[2]*q;
        const reach = unit*3.8/Math.max(0.25, 3.8 - to.depth);
        to.x = this.w/2 + this.panX + (c[0] + u[0]*p + v[0]*q)*reach;
        to.y = this.h/2 + this.panY + (c[1] + u[1]*p + v[1]*q)*reach;
        if (i && (inView(from, 0) || inView(to, 0))) gpu.line(from, to, 0.7, color, color, alpha);
        [from, to] = [to, from];
      }
    };
    for (const folder of folders) {
      const p = Object.assign(folder.node, this.project(folder.node.xyz)), r = folder.body*unit*p.scale*Math.min(1.5, this.look.size);
      const seen = home.shine*(this.focusSet && !own && !this.focusSet.has(home) ? 0.6 : 1);
      if (wide > 34 && !this.hides('orbits')) trace(folder.plane, folder.orbit, [0, 0, 0], wide > 150 ? 96 : 30, seen*(own ? 0.2 : 0.09 + 0.05*close));
      if (this.hides('planets')) continue;
      p.r = Math.max(6, r);
      if (!inView(p, folder.radius*unit*p.scale)) continue;
      if (r > 9 && !this.hides('orbits')) for (let lane = 0; lane < folder.lanes; lane++) {
        trace(folder.moonPlane, folder.body*(1.75 + 0.5*lane), folder.center, 56, seen*0.12);
      }
      // Small folders are rock or ice; the biggest are banded giants.
      const giant = folder.files.length > 11, tint = this.tintOf({ home, shade: folder.shade }, folder.seed);
      const lit = this.hovered === folder.node || this.visiting === folder.node ? 1.35 : 1;
      const away = this.focusSet && !own && !this.focusSet.has(home) && home.vis < 0.4;
      if (r > 1.3 && !away) gpu.bodies.push(p.x, p.y, p.depth, r, tint[0], tint[1], tint[2], 1.25*lit, folder.seed, giant ? 4 : folder.seed < 0.5 ? 2 : 3, home.shine,
        (folder.seed - 0.5)*1.2, ...lightOf(p), 0);
      else gpu.sprite(p, Math.min(14, Math.max(4.5, r*1.6)), color, home.shine);
      if (folder.radius*unit*p.scale > 13 && home.shine > 0.5) this.aim(p);
      if (this.visiting === p || this.hovered === p) gpu.sprite({ x: p.x, y: p.y, depth: p.depth + 0.05 }, r*1.45 + 7, [0.16, 0.72, 0.85], 0.55, 4);
    }
  }

  // Every AI tool has its own hull and running lights.
  hullOf(agent) {
    const known = { codex: { hull: 0, color: '#4fd8ff' }, claude: { hull: 1, color: '#ff9a52' }, gemini: { hull: 2, color: '#a48bff' },
      cursor: { hull: 2, color: '#d8f2ff' }, opencode: { hull: 0, color: '#8dff9a' } };
    return known[agent] || { hull: 2, color: '#9fe8d0' };
  }

  // Craft fly the way their universe turns, so a formation holds its heading.
  headingOf(home, time) {
    return home ? 1.2 - time*ORBIT_SPEED - TURN*(home.turned ??= hashUnit(home.id + ':phase')) : 0;
  }

  // A world keeps its universe's colour family with a shade of its own.
  tintOf(node, seed) {
    const shift = ['#ffb98a', '#8ad7ff', '#d3c5ff', '#9ff0c8', '#ffe2ad'][Math.floor(seed*97) % 5];
    return linear(node.shade ||= mixHex(node.home?.color || node.color, shift, 0.3 + 0.45*(seed*31 % 1)));
  }

  linkSpace(nodes, inView) {
    const { gpu, closeness: close } = this;
    for (const edge of this.connections) {
      const { a, b, link } = edge;
      const shine = Math.min(a.fade, b.fade);
      if (shine < 0.02 || a.off || b.off || this.hides('links')) continue;
      const dim = this.eventFilter ? !link[this.eventFilter] || (!this.matches.has(a) && !this.matches.has(b))
        : this.matches && !this.matches.has(a) && !this.matches.has(b);
      const lit = this.focusSet && (a === this.hovered || b === this.hovered || a === this.selected || b === this.selected);
      const owned = a.type === 'projects' && b.type === 'files' && b !== this.hovered && b !== this.selected;
      const spine = a.type === 'core', tool = a.type === 'agents', touch = b.type === 'files' && a.type === 'sessions';
      const quiet = dim ? 0.12 : this.focusSet && !lit ? 0.25 : 1;
      const from = linear(a.color), to = linear(link.failed ? '#ff8679' : b.color);
      if (owned) continue;
      if (spine) {
        if (!inView(a, 0) && !inView(b, 0)) continue;
        const alpha = shine*quiet*(lit ? 0.5 : 0.07);
        const far = Math.hypot(b.x - a.x, b.y - a.y), edge_ = Math.min(0.9, a.r*1.15/(far || 1));
        gpu.line({ x: a.x + (b.x - a.x)*edge_, y: a.y + (b.y - a.y)*edge_, depth: a.depth }, b, 0.7, from, to, 0, alpha);
        continue;
      }
      Object.assign(edge, traceRoute(edge, p => this.project(p), lit ? 28 : 14));
      const alpha = shine*quiet*(lit ? (a.type === 'projects' || b.type === 'projects' ? 0.28 : 0.5) : touch ? (link.edits ? 0.3 : 0.17) : tool ? 0.36 : 0.14 + 0.1*close);
      const width = lit ? (link.edits ? 1.2 : 0.8) : link.edits ? 0.95 : 0.7, steps = edge.path.length - 1;
      const dash = tool ? 9 : link.reads && !link.edits ? 8 : 0;
      for (let i = 0; i < steps; i++) {
        const p = edge.path[i], q = edge.path[i + 1], s = i/steps, e = (i + 1)/steps;
        if (!inView(p, 0) && !inView(q, 0)) continue;
        p.depth = a.depth + (b.depth - a.depth)*s; q.depth = a.depth + (b.depth - a.depth)*e;
        gpu.line(p, q, width, from.map((n, k) => n + (to[k] - n)*s), from.map((n, k) => n + (to[k] - n)*e), alpha, alpha, dash);
      }
      if (!dim && shine > 0.5 && (!this.focusSet || lit || edge.flashes.length)) this.trails.push(edge);
    }
    if (this.hides('wormholes')) return;
    for (const hole of this.wormholes || []) {
      // With a project selected, only its own wormholes stay clear; the rest step back.
      const { a, b } = hole, chosen = this.selected?.home || this.selected;
      const near = !chosen || chosen.type === 'agents' || chosen.type === 'core' ? 1 : chosen === a || chosen === b ? 0.7 : 0.25;
      const shine = near*Math.min(a.shine, b.shine)**0.6*Math.min(a.fade, b.fade);
      if (shine < 0.02) continue;
      Object.assign(hole, traceRoute(hole, p => this.project(p), 44));
      const { path, length } = hole, wide = Math.min(24, length*0.028 + 2.2*this.zoom);
      const ca = linear(a.color), cb = linear(b.color), strip = path.map((p, i) => {
        const t = i/(path.length - 1), r = wide*(0.32 + 0.68*Math.pow(Math.abs(2*t - 1), 3.2));
        const c = ca.map((n, k) => n + (cb[k] - n)*t), depth = a.depth + (b.depth - a.depth)*t - 0.05;
        return [-1, 1].map(u => [p.x - p.dy*r*u, p.y + p.dx*r*u, depth, u, t, length, hole.phase, shine*0.6, ...c]);
      });
      for (let i = 0; i < strip.length - 1; i++) {
        const [p0, p1] = strip[i], [q0, q1] = strip[i + 1];
        for (const v of [p0, p1, q0, q0, p1, q1]) gpu.tubes.push(...v);
      }
    }
  }

  // Holographic marks on whatever you point at or select: a reticle, and the path it really travels.
  markSpace(time) {
    const { gpu, unit } = this;
    for (const node of new Set([this.selected, this.hovered])) {
      if (!node || !this.shown.has(node) || node.fade < 0.5) continue;
      const strong = node === this.selected ? 1 : 0.55, holo = [0.16, 0.72, 0.85];
      const size = node.type === 'projects' ? node.r*0.95 : node.type === 'core' ? node.r*2.4 : Math.max(17, node.r*2.1);
      gpu.sprite({ ...node, depth: node.depth + 0.05 }, size + 7, holo, 0.6*strong, 4);
      if (!node.home) continue;
      const { moon, home, local } = node;
      const path = a => moon ? orbitPoint(moon.plane, moon.radius, a, moon.folder?.center)
        : [Math.hypot(local[0], local[2])*Math.cos(a), local[1], Math.hypot(local[0], local[2])*Math.sin(a)];
      const points = Array.from({ length: 73 }, (_, i) => this.project(this.turn(home, path(TURN*i/72), time)));
      for (let i = 0; i < 72; i++) gpu.line(points[i], points[i + 1], 0.8, holo, holo, 0.32*strong);
    }
  }

  drawWorld(ctx, node, time, index) {
    const { x, y, r, color } = node;
    if (x < -3*r || x > this.w + 3*r || y < -3*r || y > this.h + 3*r) return;
    const opacity = node.fade*(node.dim || node.faint ? 0.13 : 1);
    const turn = time * 0.006 + index * 1.73 + this.yaw;
    const tilt = this.pitch - 0.33;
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
      {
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
    if (this.gpu) return this.flyParticle({ a, b, path, length, bridge }, t, color, alpha, arrival);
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

  // Warp streaks pour out of the point the camera is flying towards, wherever it is on screen,
  // and stream back into it when the camera pulls away.
  drawJump(ctx, time) {
    const move = this.jump;
    if (!move || !this.motion) return;
    const speed = Math.min(1, Math.abs(move.stops)/2.5 + move.travel);
    const alpha = Math.sin(move.progress*Math.PI)*(0.3 + 0.7*speed);
    if (alpha < 0.02) return;
    // A destination still off screen pulls the vanishing point to the nearest edge.
    const target = this.project(move.to.target);
    const p = { x: Math.max(30, Math.min(this.w - 30, target.x)), y: Math.max(30, Math.min(this.h - 30, target.y)) };
    const span = Math.hypot(this.w, this.h);
    const outward = move.stops >= -0.1;
    const random = skyRandom(451);
    ctx.save();
    ctx.lineCap = 'round';
    for (let i = 0; i < 160; i++) {
      const angle = random()*TURN, offset = random(), width = 0.6 + random()*1.2;
      let along = (offset + time*(0.5 + speed)) % 1;
      if (!outward) along = 1 - along;
      const r = span*along*along, length = (10 + r*0.28)*speed;
      const dx = Math.cos(angle), dy = Math.sin(angle);
      ctx.globalAlpha = Math.min(1, alpha*Math.sqrt(along)*(0.45 + 0.55*random()));
      ctx.strokeStyle = i % 4 ? '#cfe6ff' : '#ffe2b0';
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(p.x + dx*r, p.y + dy*r);
      ctx.lineTo(p.x + dx*(r + length), p.y + dy*(r + length));
      ctx.stroke();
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
    this.running = playing;
    const tick = (now, redraw = false) => {
      if (this.gpu) {
        if (playing && this.lastFrame != null) {
          const gap = Math.max(0, now - this.lastFrame);
          this.elapsed += Math.min(0.1, gap/1000);
          this.gpu.pace(gap);
        }
        this.lastFrame = playing ? now : null;
        // The opening shot plays once, unless the map opens on a selection.
        if (playing && this.introAt == null && this.worlds && this.w) {
          if (this.selected) this.introAt = -99;
          else this.openingShot();
        }
        this.drawScene();
      } else if (redraw || this.jump || this.lastFrame == null || now - this.lastFrame >= 50) {
        if (playing && this.lastFrame != null) this.elapsed += Math.min(0.1, Math.max(0, now - this.lastFrame) / 1000);
        this.lastFrame = playing ? now : null;
        // While motion plays the clusters turn, so the whole scene is redrawn each frame.
        if (this.jump || playing) this.drawScene();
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
