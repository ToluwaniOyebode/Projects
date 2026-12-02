const test = require("node:test");
const assert = require("node:assert/strict");
const T = require("./terrain.js");

test("generation is deterministic per seed and normalised to [0,1]", () => {
  const a = T.generate(64, { seed: 7 }), b = T.generate(64, { seed: 7 }), c = T.generate(64, { seed: 8 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.equal(Math.min(...a), 0);
  assert.equal(Math.max(...a), 1);
});

test("island falloff pushes the edges lower than the centre", () => {
  const n = 64, h = T.generate(n, { seed: 3, island: 1 });
  const mean = (cells) => cells.reduce((s, i) => s + h[i], 0) / cells.length;
  const edge = [], centre = [];
  for (let i = 0; i < n; i++) edge.push(i, (n - 1) * n + i, i * n, i * n + n - 1);
  for (let y = 24; y < 40; y++) for (let x = 24; x < 40; x++) centre.push(y * n + x);
  assert.ok(mean(centre) > mean(edge) + 0.2, `centre ${mean(centre)} edge ${mean(edge)}`);
});

test("erosion conserves mass apart from sediment carried off the edge", () => {
  const n = 96, h = T.generate(n, { seed: 5 });
  const before = T.totalMass(h);
  const { eroded, deposited, lost } = T.erode(h, n, 20000, 11);
  assert.ok(eroded > 0 && deposited > 0);
  const drift = T.totalMass(h) - (before - lost);
  assert.ok(Math.abs(drift) < before * 1e-3, `unaccounted mass ${drift}`);
  assert.ok(lost < eroded * 0.5, "most sediment should stay on the map");
});

test("erosion is deterministic for the same seed", () => {
  const n = 64, a = T.generate(n, { seed: 2 }), b = T.generate(n, { seed: 2 });
  T.erode(a, n, 3000, 99); T.erode(b, n, 3000, 99);
  assert.deepEqual(a, b);
});

test("erosion carves: it lowers the peaks and never produces NaN", () => {
  const n = 96, h = T.generate(n, { seed: 9, ridged: 0.8 });
  const high = (m) => [...m].sort((a, b) => a - b)[Math.floor(m.length * 0.99)];
  const before = high(h);
  T.erode(h, n, 60000, 4);
  assert.ok(high(h) < before, `top 1% of heights should wear down (${before} -> ${high(h)})`);
  assert.ok(h.every(Number.isFinite));
  assert.ok(Math.max(...h) < 1.5, `no runaway spikes (max ${Math.max(...h)})`);
});

test("thermal relaxation reduces the steepest slope", () => {
  const n = 32, h = new Float32Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) h[y * n + x] = x < 16 ? 0 : 1;
  const steepest = () => { let m = 0; for (let y = 0; y < n; y++) for (let x = 0; x < n - 1; x++) m = Math.max(m, Math.abs(h[y * n + x + 1] - h[y * n + x])); return m; };
  const before = steepest(), mass = T.totalMass(h);
  T.thermal(h, n, 30, 0.02, 0.4);
  assert.ok(steepest() < before);
  assert.ok(Math.abs(T.totalMass(h) - mass) < 1e-3);
});

test("normals of a flat map point straight up and are unit length", () => {
  const n = 8, nm = T.normals(new Float32Array(n * n), n, 0.3);
  for (let i = 0; i < n * n; i++) {
    assert.ok(Math.abs(nm[i * 3 + 1] - 1) < 1e-6);
    assert.ok(Math.abs(Math.hypot(nm[i * 3], nm[i * 3 + 1], nm[i * 3 + 2]) - 1) < 1e-6);
  }
});
