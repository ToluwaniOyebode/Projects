// Run with: node --test Interactive-Web/
const test = require("node:test");
const assert = require("node:assert/strict");
const { createSimulation, parseSI, formatSI } = require("./solver.js");

const close = (actual, expected, tol, msg) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${msg || ""} expected ${expected} ± ${tol}, got ${actual}`);

// A battery from (0,0)+ to (0,4)-, grounded at the bottom.
const battery = (v, extra = {}) => ({ id: "bat", type: "dc", a: [0, 0], b: [0, 4], value: v, ...extra });
const ground = { id: "gnd", type: "ground", a: [0, 4] };

test("voltage divider splits 12 V by the resistor ratio", () => {
  const sim = createSimulation([
    battery(12), ground,
    { id: "w1", type: "wire", a: [0, 0], b: [4, 0] },
    { id: "r1", type: "resistor", a: [4, 0], b: [4, 2], value: 1000 },
    { id: "r2", type: "resistor", a: [4, 2], b: [4, 4], value: 2000 },
    { id: "w2", type: "wire", a: [4, 4], b: [0, 4] },
  ]);
  sim.step();
  close(sim.voltageAt([4, 2]), 8, 1e-4, "midpoint (gmin leaks ~nA)");
  close(sim.current("r1"), 0.004, 1e-7, "series current");
  close(sim.current("bat"), -0.004, 1e-7, "battery current flows out of + terminal");
  close(sim.current("w1"), 0.004, 1e-7, "wire carries current from battery + to resistor");
  close(sim.current("w2"), 0.004, 1e-7, "return wire back to battery -");
});

test("RC circuit reaches 63.2% after one time constant", () => {
  const R = 1000, C = 100e-6, tau = R * C, dt = 1e-5;
  const sim = createSimulation([
    battery(10), ground,
    { id: "r", type: "resistor", a: [0, 0], b: [4, 0], value: R },
    { id: "c", type: "capacitor", a: [4, 0], b: [0, 4], value: C },
  ], { dt });
  const steps = Math.round(tau / dt);
  for (let i = 0; i < steps; i++) sim.step();
  close(sim.voltageAt([4, 0]), 10 * (1 - Math.exp(-1)), 0.01, "capacitor voltage");
});

test("LC tank oscillates at 1 / (2π√LC)", () => {
  const L = 1, C = 100e-6, f = 1 / (2 * Math.PI * Math.sqrt(L * C)), dt = 1e-5;
  // Pre-charge the capacitor to 5 V via the state option, no source.
  const parts = [
    { id: "c", type: "capacitor", a: [0, 0], b: [0, 4], value: C },
    { id: "l", type: "inductor", a: [0, 0], b: [0, 4], value: L },
    ground,
  ];
  const sim = createSimulation(parts, { dt, state: new Map([["c", { v: 5, i: 0 }], ["l", { v: 5, i: 0 }]]) });
  const crossings = [];
  let prev = 5;
  for (let i = 0; i < Math.round(3 / f / dt); i++) {
    sim.step();
    const v = sim.voltageAt([0, 0]);
    if (prev > 0 && v <= 0) crossings.push(sim.time);
    prev = v;
  }
  assert.ok(crossings.length >= 2, "should cross zero repeatedly");
  close(crossings[1] - crossings[0], 1 / f, 1 / f * 0.01, "period");
  // Trapezoidal integration conserves energy: amplitude should stay near 5 V.
  let peak = 0;
  for (let i = 0; i < Math.round(1 / f / dt); i++) { sim.step(); peak = Math.max(peak, Math.abs(sim.voltageAt([0, 0]))); }
  close(peak, 5, 0.05, "amplitude");
});

test("silicon diode drops about 0.7 V at a few milliamps", () => {
  const sim = createSimulation([
    battery(5), ground,
    { id: "r", type: "resistor", a: [0, 0], b: [4, 0], value: 1000 },
    { id: "d", type: "diode", a: [4, 0], b: [0, 4] },
  ]);
  sim.step();
  assert.ok(sim.converged);
  const vd = sim.voltageAt([4, 0]);
  assert.ok(vd > 0.6 && vd < 0.75, `diode drop ${vd}`);
  close(sim.current("d"), (5 - vd) / 1000, 1e-6, "KCL through diode");
});

test("reversed diode blocks current", () => {
  const sim = createSimulation([
    battery(5), ground,
    { id: "r", type: "resistor", a: [0, 0], b: [4, 0], value: 1000 },
    { id: "d", type: "diode", a: [0, 4], b: [4, 0] },
  ]);
  sim.step();
  assert.ok(Math.abs(sim.current("r")) < 1e-7, "only nanoamp leakage");
});

test("red LED drops about 2 V", () => {
  const sim = createSimulation([
    battery(9), ground,
    { id: "r", type: "resistor", a: [0, 0], b: [4, 0], value: 330 },
    { id: "d", type: "led", a: [4, 0], b: [0, 4] },
  ]);
  sim.step();
  const v = sim.voltageAt([4, 0]);
  assert.ok(v > 1.8 && v < 2.3, `LED drop ${v}`);
});

test("RL current rises toward V/R with time constant L/R", () => {
  const R = 10, L = 1, dt = 1e-4;
  const sim = createSimulation([
    battery(10), ground,
    { id: "r", type: "resistor", a: [0, 0], b: [4, 0], value: R },
    { id: "l", type: "inductor", a: [4, 0], b: [0, 4], value: L },
  ], { dt });
  for (let i = 0; i < Math.round(L / R / dt); i++) sim.step();
  close(sim.current("l"), 1 - Math.exp(-1), 0.01, "inductor current");
});

test("open switch stops the current, closed switch conducts", () => {
  const parts = [
    battery(10), ground,
    { id: "s", type: "switch", a: [0, 0], b: [4, 0], closed: false },
    { id: "r", type: "resistor", a: [4, 0], b: [0, 4], value: 100 },
  ];
  let sim = createSimulation(parts);
  sim.step();
  assert.ok(Math.abs(sim.current("r")) < 1e-6);
  parts[2].closed = true;
  sim = createSimulation(parts);
  sim.step();
  close(sim.current("r"), 0.1, 1e-4);
});

test("current source drives I·R across a resistor", () => {
  const sim = createSimulation([
    { id: "i", type: "current", a: [0, 4], b: [0, 0], value: 0.002 },
    { id: "r", type: "resistor", a: [0, 0], b: [0, 4], value: 1500 },
    ground,
  ]);
  sim.step();
  close(sim.voltageAt([0, 0]), 3, 1e-4);
});

test("AC source follows its sine wave", () => {
  const sim = createSimulation([
    { id: "ac", type: "ac", a: [0, 0], b: [0, 4], value: 10, freq: 50 },
    { id: "r", type: "resistor", a: [0, 0], b: [0, 4], value: 100 },
    ground,
  ], { dt: 1e-4 });
  for (let i = 0; i < 50; i++) sim.step(); // 5 ms = quarter period
  close(sim.voltageAt([0, 0]), 10, 1e-6, "peak at quarter period");
});

test("a floating part does not break the solve", () => {
  const sim = createSimulation([
    battery(5), ground,
    { id: "r", type: "resistor", a: [0, 0], b: [0, 4], value: 100 },
    { id: "lonely", type: "resistor", a: [10, 10], b: [12, 10], value: 100 },
  ]);
  assert.equal(sim.step(), true);
  close(sim.current("lonely"), 0, 1e-9);
});

test("works without a ground symbol", () => {
  const sim = createSimulation([
    { id: "bat", type: "dc", a: [0, 0], b: [0, 4], value: 6 },
    { id: "r", type: "resistor", a: [0, 0], b: [0, 4], value: 3 },
  ]);
  sim.step();
  close(sim.current("r"), 2, 1e-6);
});

test("SI parsing and formatting", () => {
  assert.equal(parseSI("4.7k"), 4700);
  close(parseSI("10u"), 1e-5, 1e-18);
  close(parseSI("100nF"), 1e-7, 1e-20);
  assert.equal(parseSI("2.2MΩ"), 2.2e6);
  assert.ok(Number.isNaN(parseSI("abc")));
  assert.equal(formatSI(4700, "Ω"), "4.7 kΩ");
  assert.equal(formatSI(0.0015, "A"), "1.5 mA");
  assert.equal(formatSI(100, "V"), "100 V");
  assert.equal(formatSI(1e-5, "F"), "10 µF");
});
