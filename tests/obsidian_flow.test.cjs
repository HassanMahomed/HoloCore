// Run with node --test tests/obsidian_flow.test.cjs. No Obsidian or DOM required.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/holocore/obsidian_plugin/main.js'), 'utf8');
const { ActivityMap, globeGrid, traceRoute, along } = vm.runInNewContext(source + '\n({ ActivityMap, globeGrid, traceRoute, along })', {
  module: {},
  require: name => name === 'obsidian' ? { ItemView: class {}, Plugin: class {}, PluginSettingTab: class {} } : {},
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
