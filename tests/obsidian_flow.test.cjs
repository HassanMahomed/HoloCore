// Run with node --test tests/obsidian_flow.test.cjs. No Obsidian or DOM required.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/holocore/obsidian_plugin/main.js'), 'utf8');
const { ActivityMap, globeGrid } = vm.runInNewContext(source + '\n({ ActivityMap, globeGrid })', {
  module: {},
  require: name => name === 'obsidian' ? { ItemView: class {}, Plugin: class {}, PluginSettingTab: class {} } : {},
});

test('the globe is closed and all mesh points lie on the unit sphere', () => {
  for (const frequency of [6, 9]) {
    const { cells, corners, segments } = globeGrid(frequency);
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
  assert.equal(count((1.5-map.edges[0].phase)*3.6), 1);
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
