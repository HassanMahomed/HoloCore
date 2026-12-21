// Run with node --test tests/obsidian_flow.test.cjs. No Obsidian or DOM required.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/holocore/obsidian_plugin/main.js'), 'utf8');
const { ActivityMap, BoardView, boardLinks, globeGrid, traceRoute, along, focusCamera, cameraAt } = vm.runInNewContext(source + '\n({ ActivityMap, BoardView, boardLinks, globeGrid, traceRoute, along, focusCamera, cameraAt })', {
  module: {},
  require: name => name === 'obsidian' ? { ItemView: class {}, Plugin: class {}, PluginSettingTab: class {} } : {},
});

test('zoom and pan share a clock, and larger changes take longer', () => {
  const to = { zoom:1.65, panX:0, panY:0 };
  const move = zoom => focusCamera({ zoom, panX:130, panY:-80 }, to, 640, 0);
  assert.ok(move(0.55).duration > move(1).duration);
  for (const z of [0.55, 1, 1.65, 3.2]) {
    const flight = move(z);
    const mid = cameraAt(flight, flight.duration/2);
    assert.ok(Math.abs(mid.zoom-Math.sqrt(z*to.zoom)) < 1e-9);
    assert.equal(mid.panX,65);
    assert.equal(mid.panY,-40);
    assert.equal(cameraAt(flight, 0).zoom, z);
    assert.equal(cameraAt(flight, flight.duration+1).zoom, to.zoom);
    if (z === to.zoom) assert.equal(mid.zoom, z);
  }
});

test('only files occupy drawn contours and focus removes the selected file contour', () => {
  const map = Object.create(ActivityMap.prototype);
  map.setStatus = () => {};
  map.load({ projects:[{id:'p'}], sessions:[{id:'s'}], files:[{id:'f'},{id:'g'}], memories:[{id:'m'}],
    links:[{source:'p',target:'s'}, ...['f','g','m'].map(target => ({source:'s',target}))] });
  map.layout();
  assert.deepEqual([...map.shown].filter(n => n.tile).map(n => n.id).sort(), ['f','g']);
  assert.notEqual(map.nodes.get('f').tile, map.nodes.get('g').tile);
  map.selected = map.nodes.get('f');
  map.layout();
  assert.equal([...map.shown].filter(n => n.tile).length, 0);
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
  assert.equal(map.connections.length, 415);
  assert.equal(map.nodes.get('f0').neighbors.size, 8);
  assert.equal(map.connections.filter(e => e.primary && e.b.id === 'f0').length, 8);
  assert.equal(map.connections.filter(e => e.primary).length, 32);
  assert.equal(map.connections.filter(e => e.strands).length, 120);
  assert.equal(new Set([...map.shown].filter(n => n.tile).map(n => n.tile)).size, 400);
});

test('the globe is closed and all mesh points lie on the unit sphere', () => {
  for (const frequency of [6, 9]) {
    const { cells, corners, segments, tiles } = globeGrid(frequency);
    assert.equal(tiles.filter(t => t.length === 5).length, 12);
    assert.equal(tiles.filter(t => t.length === 6).length, cells.length-12);
    assert.equal(cells.length - segments.length + corners.length, 2);
    assert.equal(cells.length, 10*frequency**2 + 2);
    const degree = Array(corners.length).fill(0);
    for (const [a,b] of segments) { degree[a]++; degree[b]++; }
    assert.ok(degree.every(n => n === 3));
    assert.ok([...cells, ...corners].every(v => Math.abs(Math.hypot(...v) - 1) < 1e-8));
  }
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

test('the globe links files to their project and keeps them apart from memories', () => {
  const map = Object.create(ActivityMap.prototype);
  map.setStatus = () => {};
  map.load(sample());
  const project = map.nodes.get('project:a');
  assert.ok(project.neighbors.has(map.nodes.get('file:x')));
  map.layout();
  for (const id of ['file:x', 'file:y']) assert.ok(map.nodes.get(id).xyz[2] > 0, id);
  for (const id of ['memory:m', 'memory:n']) assert.ok(map.nodes.get(id).xyz[2] < 0, id);
});

test('names can be switched off entirely', () => {
  const map = Object.create(ActivityMap.prototype);
  map.names = 'off';
  let drawn = 0;
  const ctx = { measureText: () => { drawn++; return { width: 10 }; } };
  map.labelNodes(ctx, [{ type:'projects', title:'HoloCore', x:50, y:50, r:9, fade:1 }]);
  assert.equal(drawn, 0);
});

test('homes are coloured and named by kind on the globe', () => {
  const map = Object.create(ActivityMap.prototype);
  map.load({ projects:[{ id:'project:a', project:'a', kind:'project' }, { id:'project:r', project:'r', kind:'workspace' },
    { id:'project:t', project:'t', kind:'topic' }, { id:'project:old', project:'old' }],
    sessions:[], files:[], memories:[], links:[] });
  const style = id => [map.nodes.get(id).name, map.nodes.get(id).color];
  assert.deepEqual([...style('project:a')], ['Project', '#ffb45c']);
  assert.deepEqual([...style('project:r')], ['Document workspace', '#ff8fc7']);
  assert.deepEqual([...style('project:t')], ['Topic', '#c9d4e5']);
  assert.deepEqual([...style('project:old')], ['Project', '#ffb45c']);
});
