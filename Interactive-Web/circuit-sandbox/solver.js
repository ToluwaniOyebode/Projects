/*
 * Circuit Sandbox solver: transient circuit simulation by Modified Nodal Analysis.
 *
 * - Wires are merged into electrical nodes with union-find, and their currents are
 *   recovered afterwards from Kirchhoff's current law over a spanning tree.
 * - Capacitors and inductors use trapezoidal-rule companion models
 *   (an equivalent conductance in parallel with a history current source).
 * - Diodes and LEDs use the Shockley equation, solved with Newton–Raphson and
 *   SPICE-style junction voltage limiting.
 * - A tiny conductance (gmin) from every node to ground keeps floating nodes solvable.
 *
 * Works in the browser (window.CircuitSolver) and in Node (module.exports).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CircuitSolver = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const VT = 0.025852; // thermal voltage at 300 K
  const GMIN = 1e-9;
  const SWITCH_ON_RESISTANCE = 1e-3;

  // Device models for semiconductor parts.
  const DIODE_MODELS = {
    diode: { Is: 1e-14, n: 1 },   // small-signal silicon: ~0.7 V at 10 mA
    led: { Is: 1e-20, n: 2 },     // red LED: ~2.1 V at 10 mA
  };

  // Parts with two terminals; "ground" has one; "wire" only merges nodes.
  const TYPES = ["wire", "resistor", "capacitor", "inductor", "dc", "ac", "current", "switch", "diode", "led", "lamp", "ground"];

  const key = (p) => p[0] + "," + p[1];

  // ------------------------------------------------------------------ helpers
  function solveLinear(A, b) {
    // Gaussian elimination with partial pivoting. A is an array of Float64Array rows.
    const n = b.length;
    for (let col = 0; col < n; col++) {
      let pivot = col, best = Math.abs(A[col][col]);
      for (let r = col + 1; r < n; r++) {
        const v = Math.abs(A[r][col]);
        if (v > best) { best = v; pivot = r; }
      }
      if (best < 1e-300) return null; // singular
      if (pivot !== col) {
        const t = A[col]; A[col] = A[pivot]; A[pivot] = t;
        const tb = b[col]; b[col] = b[pivot]; b[pivot] = tb;
      }
      const rowC = A[col], diag = rowC[col];
      for (let r = col + 1; r < n; r++) {
        const row = A[r];
        const f = row[col] / diag;
        if (f === 0) continue;
        for (let c = col; c < n; c++) row[c] -= f * rowC[c];
        b[r] -= f * b[col];
      }
    }
    const x = new Float64Array(n);
    for (let r = n - 1; r >= 0; r--) {
      let s = b[r];
      const row = A[r];
      for (let c = r + 1; c < n; c++) s -= row[c] * x[c];
      x[r] = s / row[r];
    }
    return x;
  }

  function unionFind() {
    const parent = new Map();
    const find = (k) => {
      if (!parent.has(k)) parent.set(k, k);
      let r = k;
      while (parent.get(r) !== r) r = parent.get(r);
      while (parent.get(k) !== r) { const nx = parent.get(k); parent.set(k, r); k = nx; }
      return r;
    };
    const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
    return { find, union, keys: () => parent.keys() };
  }

  // SPICE pnjlim: keeps Newton steps on the exponential from overflowing.
  function limitJunction(vnew, vold, nVt, vcrit) {
    if (vnew > vcrit && Math.abs(vnew - vold) > 2 * nVt) {
      if (vold > 0) {
        const arg = 1 + (vnew - vold) / nVt;
        return arg > 0 ? vold + nVt * Math.log(arg) : vcrit;
      }
      return nVt * Math.log(Math.max(vnew / nVt, 1e-30));
    }
    return vnew;
  }

  // ------------------------------------------------------------- topology
  function buildTopology(parts) {
    const uf = unionFind();
    const groundKeys = [];
    for (const p of parts) {
      uf.find(key(p.a));
      if (p.type === "ground") { groundKeys.push(key(p.a)); continue; }
      uf.find(key(p.b));
      if (p.type === "wire") uf.union(key(p.a), key(p.b));
    }
    for (let i = 1; i < groundKeys.length; i++) uf.union(groundKeys[0], groundKeys[i]);

    // Reference node: ground if present, otherwise the first terminal of the first real part.
    let refRoot = null;
    if (groundKeys.length) refRoot = uf.find(groundKeys[0]);
    else {
      const first = parts.find((p) => p.type !== "wire");
      if (first) refRoot = uf.find(key(first.b));
    }

    const nodeOfRoot = new Map();
    let count = 0;
    for (const k of [...uf.keys()]) {
      const r = uf.find(k);
      if (r === refRoot) continue;
      if (!nodeOfRoot.has(r)) nodeOfRoot.set(r, count++);
    }
    const nodeAt = (p) => {
      const r = uf.find(key(p));
      return r === refRoot ? -1 : nodeOfRoot.get(r);
    };
    return { nodeAt, nodeCount: count, find: uf.find, refRoot, groundKeys };
  }

  // -------------------------------------------------------------- simulation
  function createSimulation(inputParts, options) {
    const opts = Object.assign({ dt: 2e-5 }, options || {});
    const parts = inputParts.map((p) => Object.assign({}, p));
    const topo = buildTopology(parts);
    const n = topo.nodeCount;

    // Assign an extra MNA unknown to each voltage source.
    const elements = [];
    let vsCount = 0;
    for (const p of parts) {
      if (p.type === "wire" || p.type === "ground") continue;
      const el = { part: p, i: topo.nodeAt(p.a), j: topo.nodeAt(p.b) };
      if (p.type === "dc" || p.type === "ac") el.k = n + vsCount++;
      if (p.type === "diode" || p.type === "led") {
        const m = DIODE_MODELS[p.type];
        el.nVt = m.n * VT;
        el.Is = m.Is;
        el.vcrit = el.nVt * Math.log(el.nVt / (Math.SQRT2 * el.Is));
      }
      elements.push(el);
    }
    const size = n + vsCount;

    // Per-part history (capacitor voltage/current, inductor current, diode voltage).
    const state = new Map();
    const prior = (options && options.state) || new Map();
    for (const el of elements) {
      const prev = prior.get(el.part.id);
      state.set(el.part.id, prev ? Object.assign({}, prev) : { v: 0, i: 0 });
    }

    let time = (options && options.time) || 0;
    let voltages = new Float64Array(n);
    const currents = new Map();
    let converged = true;
    let singular = false;

    const sourceValue = (p, t) => {
      if (p.type === "dc") return +p.value;
      const amp = +p.value, f = +(p.freq || 50), off = +(p.offset || 0);
      return off + amp * Math.sin(2 * Math.PI * f * t + (+(p.phase || 0) * Math.PI) / 180);
    };

    function stamp(dt, tNext, diodeV) {
      const A = Array.from({ length: size }, () => new Float64Array(size));
      const b = new Float64Array(size);
      const G = (i, j, g) => {
        if (i >= 0) A[i][i] += g;
        if (j >= 0) A[j][j] += g;
        if (i >= 0 && j >= 0) { A[i][j] -= g; A[j][i] -= g; }
      };
      // Current I flowing through the element from i to j.
      const I = (i, j, cur) => {
        if (i >= 0) b[i] -= cur;
        if (j >= 0) b[j] += cur;
      };
      for (let r = 0; r < n; r++) A[r][r] += GMIN;

      for (const el of elements) {
        const p = el.part, s = state.get(p.id), i = el.i, j = el.j;
        switch (p.type) {
          case "resistor":
          case "lamp":
            G(i, j, 1 / Math.max(+p.value, 1e-6));
            break;
          case "switch":
            if (p.closed) G(i, j, 1 / SWITCH_ON_RESISTANCE);
            break;
          case "capacitor": {
            const g = (2 * +p.value) / dt;
            G(i, j, g);
            I(i, j, -(g * s.v + s.i));
            break;
          }
          case "inductor": {
            const g = dt / (2 * +p.value);
            G(i, j, g);
            I(i, j, s.i + g * s.v);
            break;
          }
          case "current":
            I(i, j, +p.value);
            break;
          case "dc":
          case "ac": {
            const k = el.k;
            if (i >= 0) { A[i][k] += 1; A[k][i] += 1; }
            if (j >= 0) { A[j][k] -= 1; A[k][j] -= 1; }
            b[k] = sourceValue(p, tNext);
            break;
          }
          case "diode":
          case "led": {
            const vd = diodeV.get(p.id);
            const e = Math.exp(Math.min(vd / el.nVt, 700));
            const id = el.Is * (e - 1);
            const gd = (el.Is / el.nVt) * e + 1e-12;
            G(i, j, gd);
            I(i, j, id - gd * vd);
            break;
          }
        }
      }
      return { A, b };
    }

    const vOf = (x, i) => (i >= 0 ? x[i] : 0);

    function step(dtOverride) {
      const dt = dtOverride || opts.dt;
      const tNext = time + dt;
      const diodeV = new Map();
      for (const el of elements) if (el.nVt) diodeV.set(el.part.id, state.get(el.part.id).v);

      let x = null;
      converged = true;
      const hasDiodes = diodeV.size > 0;
      for (let iter = 0; iter < (hasDiodes ? 80 : 1); iter++) {
        const { A, b } = stamp(dt, tNext, diodeV);
        x = solveLinear(A, b);
        if (!x) break;
        if (!hasDiodes) break;
        let maxDelta = 0;
        for (const el of elements) {
          if (!el.nVt) continue;
          const old = diodeV.get(el.part.id);
          const raw = vOf(x, el.i) - vOf(x, el.j);
          const lim = limitJunction(raw, old, el.nVt, el.vcrit);
          maxDelta = Math.max(maxDelta, Math.abs(lim - old));
          diodeV.set(el.part.id, lim);
        }
        if (maxDelta < 1e-7) break;
        if (iter === 79) converged = false;
      }
      singular = !x;
      if (!x) return false;

      voltages = x.subarray(0, n);
      for (const el of elements) {
        const p = el.part, s = state.get(p.id);
        const v = vOf(x, el.i) - vOf(x, el.j);
        let cur = 0;
        switch (p.type) {
          case "resistor": case "lamp": cur = v / Math.max(+p.value, 1e-6); break;
          case "switch": cur = p.closed ? v / SWITCH_ON_RESISTANCE : 0; break;
          case "capacitor": { const g = (2 * +p.value) / dt; cur = g * v - (g * s.v + s.i); break; }
          case "inductor": { const g = dt / (2 * +p.value); cur = g * v + s.i + g * s.v; break; }
          case "current": cur = +p.value; break;
          case "dc": case "ac": cur = x[el.k]; break;
          case "diode": case "led": cur = el.Is * (Math.exp(Math.min(v / el.nVt, 700)) - 1); break;
        }
        s.v = v;
        s.i = cur;
        currents.set(p.id, cur);
      }
      solveWireCurrents();
      time = tNext;
      return true;
    }

    // Recover the current in each wire from KCL over a spanning tree of each wire group.
    function solveWireCurrents() {
      const wires = parts.filter((p) => p.type === "wire");
      if (!wires.length) return;
      const outflow = new Map(); // current leaving each point into non-wire parts
      const add = (k, v) => outflow.set(k, (outflow.get(k) || 0) + v);
      for (const el of elements) {
        const c = currents.get(el.part.id) || 0;
        add(key(el.part.a), c);
        add(key(el.part.b), -c);
      }
      const adj = new Map();
      const link = (k, w, other) => { if (!adj.has(k)) adj.set(k, []); adj.get(k).push({ w, other }); };
      for (const w of wires) { currents.set(w.id, 0); link(key(w.a), w, key(w.b)); link(key(w.b), w, key(w.a)); }

      const seen = new Set();
      // Root ground groups at a ground point so any imbalance lands on the ground symbol.
      const starts = [...topo.groundKeys.filter((k) => adj.has(k)), ...adj.keys()];
      for (const start of starts) {
        if (seen.has(start)) continue;
        const order = [], parentEdge = new Map();
        seen.add(start);
        const queue = [start];
        while (queue.length) {
          const k = queue.shift();
          order.push(k);
          for (const { w, other } of adj.get(k) || []) {
            if (seen.has(other)) continue;
            seen.add(other);
            parentEdge.set(other, { w, parent: k });
            queue.push(other);
          }
        }
        const subtree = new Map();
        for (let idx = order.length - 1; idx > 0; idx--) {
          const k = order[idx];
          const total = (subtree.get(k) || 0) + (outflow.get(k) || 0);
          const { w, parent } = parentEdge.get(k);
          currents.set(w.id, key(w.a) === parent ? total : -total);
          subtree.set(parent, (subtree.get(parent) || 0) + total);
        }
      }
    }

    return {
      step,
      get time() { return time; },
      get converged() { return converged; },
      get singular() { return singular; },
      state,
      parts,
      voltageAt(point) {
        const i = topo.nodeAt(point);
        return i == null || i < 0 ? 0 : voltages[i] || 0;
      },
      nodeOf: (point) => topo.nodeAt(point),
      current: (id) => currents.get(id) || 0,
      voltageAcross(part) {
        return this.voltageAt(part.a) - (part.type === "ground" ? 0 : this.voltageAt(part.b));
      },
    };
  }

  // -------------------------------------------------------------- SI values
  const PREFIX = { p: 1e-12, n: 1e-9, u: 1e-6, "µ": 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9 };
  function parseSI(text) {
    if (typeof text === "number") return text;
    const m = String(text).trim().replace(/\s+/g, "").match(/^([-+]?\d*\.?\d+(?:e[-+]?\d+)?)([pnuµmkKMG]?)[a-zA-ZΩ]*$/);
    if (!m) return NaN;
    return parseFloat(m[1]) * (m[2] ? PREFIX[m[2]] : 1);
  }
  function formatSI(v, unit, digits) {
    if (!isFinite(v)) return "–";
    const a = Math.abs(v);
    if (a < 1e-15) return "0 " + unit;
    const steps = [[1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"]];
    for (const [s, p] of steps) {
      if (a >= s * 0.9995) {
        const n = v / s;
        let txt = n.toPrecision(digits || 3);
        if (txt.includes(".") && !txt.includes("e")) txt = txt.replace(/0+$/, "").replace(/\.$/, "");
        return txt + " " + p + unit;
      }
    }
    return (v / 1e-12).toPrecision(digits || 3) + " p" + unit;
  }

  return { createSimulation, parseSI, formatSI, solveLinear, TYPES, DIODE_MODELS };
});
