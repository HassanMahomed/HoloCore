// Run with node --test tests/obsidian_flow.test.cjs. No Obsidian or DOM required.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/holocore/obsidian_plugin/main.js'), 'utf8');
const { ActivityMap, BoardView, boardLinks, traceRoute, along, focusCamera, cameraAt, gradientColor, temperatureOf, Galaxy, starOf, objectOf, lookOf } = vm.runInNewContext(source + '\n({ ActivityMap, BoardView, boardLinks, traceRoute, along, focusCamera, cameraAt, gradientColor, temperatureOf, Galaxy, starOf, objectOf, lookOf })', {
  module: {},
  require: name => name === 'obsidian' ? { ItemView: class {}, Plugin: class {}, PluginSettingTab: class {} } : {},
});

test('the camera flies to its target while zooming, and longer trips take longer', () => {
  const to = { zoom:3, panX:0, panY:0, target:[0.6, 0, 0.2] };
  const flight = from => focusCamera({ zoom:1, panX:0, panY:0, target:from }, to, 0);
  const near = flight([0.5, 0, 0.2]), far = flight([-0.6, 0, -0.4]);
  assert.ok(far.duration > near.duration);
  assert.deepEqual([...cameraAt(far, 0).target], [-0.6, 0, -0.4]);
  const end = cameraAt(far, far.duration + 1);
  assert.equal(end.zoom, 3);
  assert.deepEqual([...end.target], to.target);
  const mid = cameraAt(far, far.duration/2);
  assert.ok(Math.abs(mid.target[0]) < 1e-9);
  assert.ok(mid.zoom < Math.sqrt(3), 'a long trip pulls back mid-way');
});

test('each universe keeps files, as moons of their folder, apart from its sessions and memories', () => {
  const map = Object.create(ActivityMap.prototype);
  map.setStatus = () => {};
  map.load({ projects:[{id:'project:p', project:'p'}, {id:'project:q', project:'q'}],
    sessions:[{id:'s', project:'p', agent:'codex'},{id:'t', project:'p', agent:'claude'}, {id:'u', project:'q', agent:'codex'}],
    files:[{id:'f', project:'p', uri:'src/a.py'},{id:'g', project:'p', uri:'src/b.py'},{id:'h', project:'p', uri:'docs/c.md'}],
    memories:[{id:'m', project:'p'}, {id:'n', project:'q'}],
    links:[{source:'project:p',target:'s'},{source:'project:p',target:'t'},{source:'s',target:'f'},{source:'t',target:'g'},
      {source:'s',target:'m'},{source:'project:q',target:'n'},{source:'project:q',target:'u'}] });
  map.layout();
  const p = map.nodes.get('project:p');
  const lobe = kind => p.cluster.lobes.find(l => l.kind === kind);
  const d = (xyz, c) => Math.hypot(...xyz.map((n, k) => n - c[k]));
  for (const id of ['f','g','h']) assert.ok(d(map.nodes.get(id).local, lobe('files').center) < d(map.nodes.get(id).local, lobe('chats').center), id);
  for (const id of ['s','t','m']) assert.ok(d(map.nodes.get(id).local, lobe('chats').center) < d(map.nodes.get(id).local, lobe('files').center), id);
  assert.deepEqual([...p.cluster.folders.map(f => f.name)].sort(), ['docs', 'src']);
  assert.ok(d(map.nodes.get('f').local, map.nodes.get('g').local) < d(map.nodes.get('f').local, map.nodes.get('h').local),
    'files in one folder sit together');
  assert.equal(map.nodes.get('n').home, map.nodes.get('project:q'));
  // The AI tools are the threads between universes.
  const codex = map.nodes.get('agent:codex');
  assert.ok(codex.neighbors.has(map.nodes.get('s')) && codex.neighbors.has(map.nodes.get('u')));
  assert.ok(map.shown.has(codex));
  // Folders are planets on separate orbits, and their files stay with them as moons.
  const [one, two] = p.cluster.folders;
  assert.ok(Math.abs(one.orbit - two.orbit) > one.body + two.body, 'planets are spaced out');
  const before = map.nodes.get('f').xyz, m = map.nodes.get('m'), s = map.nodes.get('s'), apart = d(m.xyz, s.xyz);
  map.placeOrbits(200);
  assert.ok(d(before, map.nodes.get('f').xyz) > 1e-3, 'the universe turns');
  assert.ok(Math.abs(d(m.xyz, s.xyz) - apart) < 1e-9, 'chats turn as one piece');
  for (const folder of p.cluster.folders) for (const file of folder.files) {
    assert.ok(Math.abs(d(file.local, folder.center) - file.moon.radius) < 1e-9, file.id + ' stays in orbit round its folder');
  }
});
test("inside a universe each AI tool has its own cluster of chats and memories, apart from the files", () => {
  const map = Object.create(ActivityMap.prototype);
  map.setStatus = () => {};
  const sessions = ['c1','c2','c3'].map(id => ({ id, project:'p', agent:'codex' }))
    .concat(['k1','k2'].map(id => ({ id, project:'p', agent:'claude' })));
  const files = ['a.py', 'b.py', 'docs/c.md'].map(label => ({ id: label, project: 'p', label }));
  map.load({ projects:[{id:'project:p', project:'p'}], sessions, files,
    memories:[{id:'m', project:'p'}, {id:'core', project:'p'}],
    links:[...sessions.map(s => ({source:'project:p', target:s.id})), {source:'c1', target:'m'}, {source:'project:p', target:'core'},
      ...files.map(f => ({source:'c1', target:f.id}))] });
  map.layout();
  const cluster = map.nodes.get('project:p').cluster;
  const sector = agent => cluster.sectors.find(s => s.agent === agent);
  assert.deepEqual([...cluster.sectors.map(s => s.agent)].sort(), ['claude', 'codex', 'project']);
  const near = (id, agent) => {
    const at = map.nodes.get(id).local;
    const own = Math.hypot(...at.map((n, k) => n - sector(agent).center[k]));
    return cluster.sectors.every(s => s.agent === agent || Math.hypot(...at.map((n, k) => n - s.center[k])) > own);
  };
  for (const id of ['c1', 'c2', 'c3', 'm']) assert.ok(near(id, 'codex'), id + ' sits in the Codex cluster');
  for (const id of ['k1', 'k2']) assert.ok(near(id, 'claude'), id + ' sits in the Claude cluster');
  assert.ok(near('core', 'project'), 'project memories have their own cluster');
  // Files stay in their own ball above every chat cluster.
  const lowestFile = Math.max(...files.map(f => map.nodes.get(f.id).local[1]));
  for (const s of sessions) assert.ok(map.nodes.get(s.id).local[1] > lowestFile, s.id + ' lies below the files');
});
test('busy maps preserve shared junctions and bound the number of detailed routes', () => {
  const map = Object.create(ActivityMap.prototype);
  map.setStatus = () => {};
  const files = Array.from({length:400}, (_,i) => ({id:'f'+i}));
  const sessions = Array.from({length:8}, (_,i) => ({id:'s'+i}));
  map.load({ projects:[{id:'p'}], sessions, files, memories:[],
    links:[...sessions.map(s => ({source:'p',target:s.id})),
      ...files.map((f,i) => ({source:'s'+i%8,target:f.id})),
      ...sessions.slice(1).map(s => ({source:s.id,target:'f0'}))] });
  map.layout();
  assert.equal(map.connections.length, 416, 'plus the bridge from HoloCore to the project');
  assert.equal(map.nodes.get('f0').neighbors.size, 8);
  assert.equal(map.connections.filter(e => e.primary && e.b.id === 'f0').length, 8);
  assert.equal(map.connections.filter(e => e.primary).length, 32);
  assert.equal(map.connections.filter(e => e.strands).length, 120);
  assert.equal(map.shown.size, 410, 'plus the HoloCore core');
});

test('recorded flow, overlapping new changes, failures and reduced motion', () => {
  const map = Object.create(ActivityMap.prototype);
  const particles = [];
  Object.assign(map, { motion: true, flow: true, elapsed: 0,
    drawParticle: (_, edge, t, color) => particles.push({ t, color }) });
  let previous;
  function receive(reads, failed = 0) {
    const data = { projects: [], memories: [], sessions: [{ id: 's', agent: 'codex' }],
      files: [{ id: 'f', label: 'test.py', touches: reads + failed }],
      links: [{ source: 's', target: 'f', reads, failed, latest: 'same-timestamp' }] };
    map.load(data, previous);
    previous = data;
    map.trails = map.edges;
  }
  function count(time) {
    particles.length = 0;
    map.elapsed = time;
    map.drawSignal(null, map.edges[0], time, 0);
    return particles.length;
  }
  receive(1);
  assert.equal(count((1.25-map.edges[0].phase)*4.4), 1);
  map.flow = false;
  assert.equal(count(6), 0);
  receive(2);
  assert.equal(count(6.5), 1);
  assert.equal(particles[0].color, '#ffce79');
  receive(2, 1);
  assert.equal(count(7), 2);
  assert.ok(particles[0].t > particles[1].t);
  assert.equal(particles[1].color, '#ff8679');
  receive(2, 1);
  assert.equal(count(7.1), 2);
  assert.equal(count(9.1), 0);
  map.motion = false;
  receive(3, 1);
  assert.equal(count(9.5), 0);
});

test('curved light trails start and finish at their recorded endpoints', () => {
  const project = ([x,y]) => ({ x:x*200, y:y*200 });
  const a = { xyz:[0,0,0], x:0, y:0 }, b = { xyz:[1,0,0], x:200, y:0 };
  const { path, length } = traceRoute({ a, b, phase:0.7 }, project, 48);
  assert.ok(length > 200);
  assert.ok(Math.abs(along(path,0.5).y) > 10);
  assert.equal(along(path,0).x, 0);
  assert.equal(along(path,1).x, 200);
  assert.equal(along(path,1).y, 0);
  assert.equal(traceRoute({ a, b:a, phase:0.5 }, project, 20).length, 0);
  a.x = 100; a.y = -40; b.x = 358; b.y = 64;
  const moving = traceRoute({ a, b, phase:0.7 }, project, 48).path;
  assert.equal(moving[0].x, a.x);
  assert.equal(moving[0].y, a.y);
  assert.equal(moving.at(-1).x, b.x);
  assert.equal(moving.at(-1).y, b.y);
});

test('a file event follows the project to session signal even with reversed link order', () => {
  const map = Object.create(ActivityMap.prototype);
  Object.assign(map,{ motion:true, elapsed:2 });
  const sample = actions => ({
    projects:[{ id:'p' }], sessions:[{ id:'s', actions }], memories:[], files:[{ id:'f' }],
    links:[{ source:'s', target:'f', edits:actions },{ source:'p', target:'s' }],
  });
  const first = sample(1);
  map.load(first);
  map.load(sample(2), first);
  const [file, session] = map.edges.map(e => e.flashes[0]);
  assert.equal(file.start, session.start + session.duration);
});

test('both ends of a wormhole glow together as a particle crosses its waist', () => {
  const map = Object.create(ActivityMap.prototype);
  const a = { xyz:[0,0,0], x:0, y:0, r:4 };
  const b = { xyz:[1,0,0], x:200, y:0, r:4 };
  const route = traceRoute({ a, b, phase:0.7 }, ([x,y]) => ({ x:x*200, y:y*200 }), 48);
  const edge = { a, b, ...route, bridge:true };
  const ctx = {
    createLinearGradient: () => ({ addColorStop() {} }),
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
  };
  const glows = [];
  map.star = () => {};
  map.glow = (_, x, y, r, color, strength) => glows.push({ x, y, strength });
  map.drawParticle(ctx, edge, 0.5, '#ffce79', 1);
  assert.deepEqual(glows.map(g => [g.x,g.y]), [[0,0],[200,0]]);
  assert.ok(glows[0].strength > 0);
  assert.equal(glows[0].strength, glows[1].strength);
  glows.length = 0;
  map.drawParticle(ctx, { ...edge, bridge:false }, 0.5, '#ffce79', 1);
  assert.equal(glows.length, 0);
});

const sample = () => ({
  projects:[{ id:'project:a', project:'a' }],
  sessions:[{ id:'session:1', project:'a' }, { id:'session:2', project:'a' }],
  files:[{ id:'file:x', project:'a', latest:'t' }, { id:'file:y', project:'a', latest:'t' }],
  memories:[{ id:'memory:m', project:'a' }, { id:'memory:n', project:'a' }],
  links:[{ source:'project:a', target:'session:1' }, { source:'project:a', target:'session:2' },
    { source:'session:2', target:'file:y', reads:1 }, { source:'session:1', target:'file:x', edits:1 },
    { source:'session:1', target:'memory:m' }, { source:'project:a', target:'memory:n' }],
});

test('the board reads project, then its files, then the sessions and memories behind them', () => {
  const data = sample();
  const links = [...boardLinks(data).map(l => l.source + '>' + l.target)].sort();
  assert.deepEqual(links, ['file:x>session:1', 'file:y>session:2', 'project:a>file:x', 'project:a>file:y',
    'project:a>memory:n', 'session:1>memory:m']);
  const ordered = BoardView.prototype.order(data, boardLinks(data));
  assert.deepEqual([...Object.keys(ordered)], ['projects', 'files', 'sessions', 'memories']);
  assert.deepEqual([...ordered.files.map(i => i.id)], ['file:x', 'file:y']);
  assert.deepEqual([...ordered.sessions.map(i => i.id)], ['session:1', 'session:2']);
  assert.deepEqual([...ordered.memories.map(i => i.id)], ['memory:n', 'memory:m']);
});

test('the map links files to their project and keeps them apart from memories', () => {
  const map = Object.create(ActivityMap.prototype);
  map.setStatus = () => {};
  map.load(sample());
  const project = map.nodes.get('project:a');
  assert.ok(project.neighbors.has(map.nodes.get('file:x')));
  map.layout();
  const files = project.cluster.lobes.find(l => l.kind === 'files').center;
  const near = id => Math.hypot(...map.nodes.get(id).local.map((n, k) => n - files[k]));
  for (const file of ['file:x', 'file:y']) for (const memory of ['memory:m', 'memory:n']) assert.ok(near(file) < near(memory), file);
});

test('names can be switched off entirely', () => {
  const map = Object.create(ActivityMap.prototype);
  map.names = 'off';
  let drawn = 0;
  const ctx = { measureText: () => { drawn++; return { width: 10 }; } };
  map.labelNodes(ctx, [{ type:'projects', title:'HoloCore', x:50, y:50, r:9, fade:1 }]);
  assert.equal(drawn, 0);
});

test('every universe has its own colour, its sun burns by recency, and HoloCore sits at the centre', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const day = 86400000;
  assert.equal(temperatureOf({ last_activity: new Date(now - day/2).toISOString() }, now).label, 'Today');
  assert.equal(temperatureOf({ last_activity: new Date(now - 3*day).toISOString() }, now).label, 'This week');
  assert.equal(temperatureOf({ last_activity: new Date(now - 90*day).toISOString() }, now).label, 'Earlier');
  assert.equal(temperatureOf({}, now).label, 'No sessions yet');
  assert.ok(temperatureOf({ last_activity: new Date(now - day/2).toISOString() }, now).glow > temperatureOf({}, now).glow);
  // A smooth gradient: nearby points differ a little, the ends differ a lot.
  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const apart = (s, t) => Math.hypot(...rgb(gradientColor(s)).map((n, k) => n - rgb(gradientColor(t))[k]));
  assert.ok(apart(0.5, 0.55) < 30 && apart(0, 1) > 150);
  const map = Object.create(ActivityMap.prototype);
  map.setStatus = () => {};
  map.load({ projects:[{ id:'project:a', project:'a', kind:'project', last_activity: new Date().toISOString() },
    { id:'project:r', project:'r', kind:'workspace' }, { id:'project:t', project:'t', kind:'topic' }, { id:'project:old', project:'old' }],
    sessions:[{ id:'s', project:'a', agent:'codex' }], files:[{ id:'f', project:'a' }], memories:[],
    links:[{ source:'project:a', target:'s' }, { source:'s', target:'f' }] });
  assert.equal(map.nodes.get('project:r').name, 'Document workspace');
  assert.equal(map.nodes.get('project:t').name, 'Topic');
  assert.equal(map.nodes.get('project:old').name, 'Project');
  assert.ok(map.nodes.get('project:a').sun && !map.nodes.get('project:r').sun);
  map.layout();
  const homes = ['a', 'r', 't', 'old'].map(id => map.nodes.get('project:' + id));
  assert.ok(homes.every(h => /^#[0-9a-f]{6}$/.test(h.color)), 'every universe has a colour from the gradient');
  assert.ok(homes[0].glowing > homes[3].glowing, 'a worked-on sun burns brighter');
  const core = map.nodes.get('core:holocore');
  assert.deepEqual([...core.xyz], [0, 0, 0]);
  for (const home of homes) assert.ok(core.neighbors.has(home), 'HoloCore is bridged to ' + home.id);
  assert.ok(core.neighbors.has(map.nodes.get('agent:codex')), 'and to every AI tool');
  const tool = Math.hypot(...map.nodes.get('agent:codex').xyz);
  for (const home of homes) assert.ok(Math.hypot(...home.cluster.center) > tool, 'the AI tools sit nearer the core than ' + home.id);
  assert.ok(homes.some(h => Math.abs(h.cluster.center[1]) > 0.05), 'universes fill an orb, not a flat disc');
});

test('wormholes join only worlds an AI tool worked in, and similar worlds drift together', () => {
  const map = Object.create(ActivityMap.prototype);
  map.setStatus = () => {};
  const projects = ['a', 'b', 'c', 'd', 'e', 'f'].map(p => ({ id: 'project:' + p, project: p, root: 'C:\\Work\\' + p }));
  const sessions = [{ id: 's1', project: 'a', agent: 'codex' }, { id: 's2', project: 'b', agent: 'codex' }];
  map.load({ projects, sessions, files: [], memories: [],
    links: sessions.map(s => ({ source: 'project:' + s.project, target: s.id })) });
  map.layout();
  assert.deepEqual([...map.wormholes.map(w => w.key)], ['project:a~project:b']);
  const gap = (x, y) => Math.hypot(...map.nodes.get('project:' + x).cluster.center.map((n, k) => n - map.nodes.get('project:' + y).cluster.center[k]));
  // Both carry a chat layer, so their outlines are 1.5 times their size, with room left between them.
  const touching = 1.32*1.5*(map.nodes.get('project:a').cluster.size + map.nodes.get('project:b').cluster.size);
  assert.ok(gap('a', 'b') < 1.3*touching, 'worlds sharing an AI tool are pulled close together');
  const home = map.nodes.get('project:a');
  assert.ok(['gas', 'dust', 'debris'].includes(home.cluster.style));
  assert.ok(home.cluster.matter.length > 0);
});

test('the graphics card layer stays optional and its flights follow real wormholes', () => {
  const map = Object.create(ActivityMap.prototype);
  const a = { id:'a' }, b = { id:'b' }, c = { id:'c' };
  map.wormholes = [{ a, b }];
  assert.ok(map.wormholeBetween(b, a));
  assert.ok(!map.wormholeBetween(a, c));
  assert.ok(!map.wormholeBetween(null, a));
  assert.notEqual(map.hullOf('codex').hull, map.hullOf('claude').hull);
  assert.ok(map.hullOf('some-new-tool').color);
  const broken = { getContext: () => null };
  assert.equal(Galaxy.create(broken, () => {}), null, 'without WebGL2 the map keeps its 2D drawing');
});

test('stars and orbiting objects are chosen by what they stand for', () => {
  const home = { id: 'project:x' };
  assert.equal(starOf(home, 0.1, 3, 1, false).type, 'dwarf');
  assert.equal(starOf(home, 0.9, 90, 2, false).type, 'double');
  assert.equal(starOf(home, 0.9, 90, 2, true).live, true);
  assert.ok(starOf(home, 1, 90, 1, false).grow > starOf(home, 0, 90, 1, false).grow, 'heavier projects are bigger stars');
  assert.deepEqual(['src/a.py', 'README.md', 'logo.PNG', 'package.json', 'LICENSE'].map(label => objectOf({ label })),
    ['satellite', 'moon', 'comet', 'asteroid', 'asteroid']);
});

test('the View panel hides layers, spreads projects and ignores damaged settings', () => {
  const look = lookOf({ hide: { satellites: true, nonsense: true, moons: 'yes' }, size: 99, speed: 'fast', space: 1.5 });
  assert.deepEqual({ ...look.hide }, { satellites: true });
  assert.equal(look.size, 1.8);
  assert.equal(look.speed, 1);
  const map = Object.create(ActivityMap.prototype);
  map.setStatus = () => {};
  map.load({ projects: ['a', 'b', 'c'].map(p => ({ id: 'project:' + p, project: p })), sessions: [], memories: [],
    files: [{ id: 'f', project: 'a', label: 'x.py' }, { id: 'g', project: 'a', label: 'x.md' }],
    links: [] });
  map.layout();
  const reach = () => Math.hypot(...map.nodes.get('project:b').xyz), before = reach();
  map.look = look;
  map.spread();
  assert.ok(Math.abs(reach() - 1.5*before) < 1e-9);
  assert.ok(map.hides(map.layerOf(map.nodes.get('f'))), 'code is hidden with the satellites');
  assert.ok(!map.hides(map.layerOf(map.nodes.get('g'))), 'documents still show');
  assert.ok(!map.hides(map.layerOf(map.nodes.get('project:a'))));
});
