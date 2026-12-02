/*
 * Circuit Sandbox editor: drawing, interaction, scope and sharing.
 * The physics lives in solver.js; this file never does circuit math itself.
 */
(function () {
  "use strict";
  const S = window.CircuitSolver;
  const $ = (id) => document.getElementById(id);

  // -------------------------------------------------------------- catalogue
  const CATALOG = {
    select:    { label: "Select" },
    wire:      { label: "Wire" },
    resistor:  { label: "Resistor", value: 1000, unit: "Ω", field: "Resistance" },
    capacitor: { label: "Capacitor", value: 100e-6, unit: "F", field: "Capacitance" },
    inductor:  { label: "Inductor", value: 1, unit: "H", field: "Inductance" },
    dc:        { label: "Battery", value: 9, unit: "V", field: "Voltage" },
    ac:        { label: "AC source", value: 12, unit: "V", field: "Peak voltage", freq: 50 },
    current:   { label: "Current src", value: 0.01, unit: "A", field: "Current" },
    switch:    { label: "Switch", closed: true },
    diode:     { label: "Diode" },
    led:       { label: "LED" },
    lamp:      { label: "Lamp", value: 100, unit: "Ω", field: "Resistance", rating: 1 },
    ground:    { label: "Ground" },
  };
  const TOOL_ORDER = Object.keys(CATALOG);

  // ------------------------------------------------------------------ state
  const canvas = $("board");
  const ctx = canvas.getContext("2d");
  const DT = 2e-5;
  const MAX_STEPS_PER_FRAME = 500;

  let parts = [];
  let nextId = 1;
  let selectedId = null;
  let tool = "select";
  let view = { x: 0, y: 0, zoom: 1 };
  let sim = null;
  let running = true;
  let simRate = 0.05;          // simulated seconds per real second
  let throttled = false;
  const undoStack = [];
  const dotPhase = new Map();
  let vScale = 5;              // smoothed max |V| for wire colouring
  const traces = [];           // scope traces
  const TRACE_COLORS = ["#ffb347", "#6fd3ff", "#b4f27a", "#ff7aa8"];

  const GRID = 20;             // px per grid unit at zoom 1

  // ------------------------------------------------------------- geometry
  const toScreen = (p) => [p[0] * GRID * view.zoom + view.x, p[1] * GRID * view.zoom + view.y];
  const toWorld = (sx, sy) => [(sx - view.x) / (GRID * view.zoom), (sy - view.y) / (GRID * view.zoom)];
  const snap = (w) => [Math.round(w[0]), Math.round(w[1])];
  const same = (a, b) => a[0] === b[0] && a[1] === b[1];
  const pkey = (p) => p[0] + "," + p[1];
  const groundTail = (p) => [p.a[0], p.a[1] + 1];

  function distToSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const L2 = dx * dx + dy * dy;
    let t = L2 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  // ----------------------------------------------------------- simulation
  function rebuild(keepTime = true) {
    const prev = sim;
    sim = S.createSimulation(parts, {
      dt: DT,
      state: prev ? prev.state : undefined,
      time: keepTime && prev ? prev.time : 0,
    });
    // Settle the operating point so a freshly edited circuit doesn't flash.
    sim.step();
    $("partcount").textContent = parts.length;
    const nodes = new Set();
    for (const p of parts) { nodes.add(sim.nodeOf(p.a)); if (p.type !== "ground") nodes.add(sim.nodeOf(p.b)); }
    $("nodecount").textContent = nodes.size;
    refreshInspector();
  }

  function restart() {
    sim = null;
    for (const t of traces) t.data.length = 0;
    rebuild(false);
  }

  // ------------------------------------------------------------ undo/save
  const snapshot = () => JSON.stringify(parts);
  function pushUndo() {
    undoStack.push(snapshot());
    if (undoStack.length > 100) undoStack.shift();
  }
  function undo() {
    if (!undoStack.length) return;
    parts = JSON.parse(undoStack.pop());
    if (!parts.some((p) => p.id === selectedId)) selectedId = null;
    rebuild();
  }

  function encode(list) {
    const compact = list.map((p) => {
      const o = { t: p.type, a: p.a };
      if (p.type !== "ground") o.b = p.b;
      for (const k of ["value", "freq", "closed", "rating"]) if (p[k] !== undefined) o[k] = p[k];
      return o;
    });
    return btoa(unescape(encodeURIComponent(JSON.stringify(compact))));
  }
  function decode(str) {
    const arr = JSON.parse(decodeURIComponent(escape(atob(str))));
    return arr.map((o) => {
      const p = Object.assign({ id: "p" + nextId++, type: o.t, a: o.a, b: o.b || o.a }, o);
      delete p.t;
      return p;
    });
  }

  // --------------------------------------------------------------- examples
  const W = (a, b) => ({ type: "wire", a, b });
  const EXAMPLES = {
    "Bridge rectifier lighting an LED": {
      parts: [
        W([8, 8], [8, 16]), W([8, 16], [10, 16]), { type: "ac", a: [10, 16], b: [14, 16], value: 12, freq: 50 },
        W([14, 16], [16, 16]), W([16, 16], [16, 8]),
        { type: "diode", a: [8, 8], b: [12, 4] }, { type: "diode", a: [16, 8], b: [12, 4] },
        { type: "diode", a: [12, 12], b: [8, 8] }, { type: "diode", a: [12, 12], b: [16, 8] },
        { type: "ground", a: [12, 12] },
        W([12, 4], [20, 4]), { type: "capacitor", a: [20, 4], b: [20, 8], value: 470e-6 }, { type: "ground", a: [20, 8] },
        W([20, 4], [24, 4]), { type: "resistor", a: [24, 4], b: [24, 8], value: 470 },
        { type: "led", a: [24, 8], b: [24, 12] }, { type: "ground", a: [24, 12] },
      ],
      plots: [[2, "v"], [11, "v"]], rate: 0.05,
    },
    "RC charging (flip the switch)": {
      parts: [
        { type: "dc", a: [4, 4], b: [4, 10], value: 9 }, W([4, 4], [6, 4]),
        { type: "switch", a: [6, 4], b: [10, 4], closed: false },
        { type: "resistor", a: [10, 4], b: [16, 4], value: 1000 },
        { type: "capacitor", a: [16, 4], b: [16, 10], value: 470e-6 },
        W([16, 10], [4, 10]), { type: "ground", a: [4, 10] },
        W([16, 4], [22, 4]), { type: "lamp", a: [22, 4], b: [22, 10], value: 2000, rating: 0.04 }, W([22, 10], [16, 10]),
      ],
      plots: [[4, "v"], [3, "i"]], rate: 0.5,
    },
    "LC tank ringing (open the switch)": {
      parts: [
        { type: "dc", a: [4, 4], b: [4, 10], value: 5 }, W([4, 4], [6, 4]),
        { type: "resistor", a: [6, 4], b: [10, 4], value: 100 },
        { type: "switch", a: [10, 4], b: [14, 4], closed: true },
        { type: "capacitor", a: [14, 4], b: [14, 10], value: 100e-6 },
        W([14, 4], [20, 4]), { type: "inductor", a: [20, 4], b: [20, 10], value: 1 }, W([20, 10], [14, 10]),
        W([14, 10], [4, 10]), { type: "ground", a: [4, 10] },
      ],
      plots: [[4, "v"], [6, "i"]], rate: 0.05,
    },
    "Lamps in series and parallel": {
      parts: [
        { type: "dc", a: [4, 4], b: [4, 12], value: 12 }, W([4, 4], [10, 4]),
        { type: "lamp", a: [10, 4], b: [10, 8], value: 100, rating: 1.44 }, { type: "lamp", a: [10, 8], b: [10, 12], value: 100, rating: 1.44 },
        W([10, 4], [16, 4]), { type: "lamp", a: [16, 4], b: [16, 12], value: 100, rating: 1.44 },
        W([16, 12], [10, 12]), W([10, 12], [4, 12]), { type: "ground", a: [4, 12] },
      ],
      plots: [[2, "v"], [5, "v"]], rate: 0.05,
    },
    "Half-wave rectifier": {
      parts: [
        { type: "ac", a: [4, 4], b: [4, 10], value: 9, freq: 50 }, W([4, 4], [6, 4]),
        { type: "diode", a: [6, 4], b: [10, 4] }, { type: "resistor", a: [10, 4], b: [10, 10], value: 1000 },
        W([10, 10], [4, 10]), { type: "ground", a: [4, 10] },
      ],
      plots: [[0, "v"], [3, "v"]], rate: 0.03,
    },
    "Blank board": { parts: [], plots: [], rate: 0.05 },
  };

  function loadParts(list, plots, rate) {
    parts = list.map((p) => {
      const base = CATALOG[p.type] || {};
      const part = { id: "p" + nextId++, type: p.type, a: p.a.slice(), b: (p.b || p.a).slice() };
      for (const k of ["value", "freq", "closed", "rating"]) {
        if (p[k] !== undefined) part[k] = p[k];
        else if (base[k] !== undefined) part[k] = base[k];
      }
      return part;
    });
    selectedId = null;
    traces.length = 0;
    sim = null;
    rebuild(false);
    for (const [idx, kind] of plots || []) if (parts[idx]) addTrace(parts[idx].id, kind);
    if (rate) setRate(rate);
    fitView();
  }

  function fitView() {
    const pts = parts.flatMap((p) => (p.type === "ground" ? [p.a, groundTail(p)] : [p.a, p.b]));
    const panelW = window.innerWidth > 560 ? 348 : 0;
    const scopeH = window.innerWidth > 560 ? 0 : 140;
    const availW = canvas.clientWidth - panelW - 40, availH = canvas.clientHeight - 260 - scopeH;
    if (!pts.length) { view = { x: panelW + 40, y: 40, zoom: 1.2 }; return; }
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const minX = Math.min(...xs) - 1, maxX = Math.max(...xs) + 1, minY = Math.min(...ys) - 1, maxY = Math.max(...ys) + 1;
    const zoom = Math.max(0.6, Math.min(2.6, availW / ((maxX - minX) * GRID), Math.max(availH, 200) / ((maxY - minY) * GRID)));
    const top = window.innerWidth > 560 ? 30 : scopeH + 20;
    view = {
      zoom,
      x: panelW + 20 + (availW - (maxX - minX) * GRID * zoom) / 2 - minX * GRID * zoom,
      y: top + Math.max(0, (Math.max(availH, 200) - (maxY - minY) * GRID * zoom) / 2) - minY * GRID * zoom,
    };
  }

  // ---------------------------------------------------------------- drawing
  let dpr = 1;
  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(canvas.clientWidth * dpr);
    canvas.height = Math.floor(canvas.clientHeight * dpr);
    const sc = $("scope");
    sc.width = Math.floor(sc.clientWidth * dpr);
    sc.height = Math.floor(sc.clientHeight * dpr);
  }

  function voltColor(v) {
    const t = Math.max(-1, Math.min(1, v / vScale));
    const base = [94, 110, 124];
    const hot = t >= 0 ? [210, 52, 40] : [40, 96, 214];
    const k = Math.sqrt(Math.abs(t));
    const c = base.map((b, i) => Math.round(b + (hot[i] - b) * k));
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  }

  function drawGrid() {
    const step = GRID * view.zoom;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--paper");
    ctx.fillRect(0, 0, w, h);
    const x0 = ((view.x % step) + step) % step, y0 = ((view.y % step) + step) % step;
    const majorEvery = 5;
    const ix0 = Math.round((x0 - view.x) / step), iy0 = Math.round((y0 - view.y) / step);
    for (let pass = 0; pass < 2; pass++) {
      ctx.beginPath();
      ctx.strokeStyle = pass ? "#bfccd6" : "#d6dee5";
      ctx.lineWidth = 1;
      for (let x = x0, i = ix0; x < w; x += step, i++) {
        if ((((i % majorEvery) + majorEvery) % majorEvery === 0) !== !!pass) continue;
        ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, h);
      }
      for (let y = y0, i = iy0; y < h; y += step, i++) {
        if ((((i % majorEvery) + majorEvery) % majorEvery === 0) !== !!pass) continue;
        ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(w, Math.round(y) + 0.5);
      }
      ctx.stroke();
    }
  }

  // Draws a part's symbol into a local frame: x runs from a (-len/2) to b (+len/2).
  function drawSymbol(c, type, len, u, colA, colB, part, extra) {
    const lw = Math.max(1.5, 2 * Math.min(u / GRID, 1.4));
    c.lineWidth = lw;
    c.lineCap = "round";
    c.lineJoin = "round";
    const ink = "#1c2b38";
    const half = len / 2;
    const lead = (body) => {
      const h = Math.min(body / 2, half);
      c.strokeStyle = colA; c.beginPath(); c.moveTo(-half, 0); c.lineTo(-h, 0); c.stroke();
      c.strokeStyle = colB; c.beginPath(); c.moveTo(h, 0); c.lineTo(half, 0); c.stroke();
      return h;
    };
    const grad = (h) => {
      const g = c.createLinearGradient(-h, 0, h, 0);
      g.addColorStop(0, colA); g.addColorStop(1, colB);
      return g;
    };

    switch (type) {
      case "wire": {
        c.strokeStyle = colA; c.beginPath(); c.moveTo(-half, 0); c.lineTo(half, 0); c.stroke();
        break;
      }
      case "resistor": {
        const h = lead(2 * u), amp = 0.32 * u, n = 6;
        c.strokeStyle = grad(h);
        c.beginPath(); c.moveTo(-h, 0);
        for (let i = 0; i < n; i++) c.lineTo(-h + ((i + 0.5) * 2 * h) / n, i % 2 ? amp : -amp);
        c.lineTo(h, 0); c.stroke();
        break;
      }
      case "lamp": {
        const r = 0.75 * u; lead(2 * r);
        const glow = extra.glow || 0;
        if (glow > 0.01) {
          const g = c.createRadialGradient(0, 0, 0, 0, 0, r * 3.2);
          g.addColorStop(0, `rgba(255, 214, 92, ${0.85 * glow})`);
          g.addColorStop(1, "rgba(255, 214, 92, 0)");
          c.fillStyle = g; c.beginPath(); c.arc(0, 0, r * 3.2, 0, Math.PI * 2); c.fill();
        }
        c.fillStyle = `rgba(255, ${Math.round(250 - 40 * glow)}, ${Math.round(235 - 150 * glow)}, 1)`;
        c.strokeStyle = ink; c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); c.fill(); c.stroke();
        const d = r * 0.62;
        c.beginPath(); c.moveTo(-d, -d); c.lineTo(d, d); c.moveTo(-d, d); c.lineTo(d, -d); c.stroke();
        break;
      }
      case "capacitor": {
        const gap = 0.18 * u, hgt = 0.62 * u;
        lead(2 * gap);
        c.strokeStyle = colA; c.beginPath(); c.moveTo(-gap, -hgt); c.lineTo(-gap, hgt); c.stroke();
        c.strokeStyle = colB; c.beginPath(); c.moveTo(gap, -hgt); c.lineTo(gap, hgt); c.stroke();
        break;
      }
      case "inductor": {
        const h = lead(2 * u), n = 4, r = h / n;
        c.strokeStyle = grad(h);
        c.beginPath();
        for (let i = 0; i < n; i++) c.arc(-h + r * (2 * i + 1), 0, r, Math.PI, 0, false);
        c.stroke();
        break;
      }
      case "dc": {
        const gap = 0.2 * u;
        lead(2 * gap);
        c.strokeStyle = colA; c.beginPath(); c.moveTo(-gap, -0.7 * u); c.lineTo(-gap, 0.7 * u); c.stroke();
        c.lineWidth = lw * 2.2;
        c.strokeStyle = colB; c.beginPath(); c.moveTo(gap, -0.35 * u); c.lineTo(gap, 0.35 * u); c.stroke();
        c.lineWidth = lw;
        c.strokeStyle = ink;
        const px = -gap - 0.45 * u, py = -0.62 * u, s = 0.16 * u;
        c.beginPath(); c.moveTo(px - s, py); c.lineTo(px + s, py); c.moveTo(px, py - s); c.lineTo(px, py + s); c.stroke();
        break;
      }
      case "ac":
      case "current": {
        const r = 0.8 * u; lead(2 * r);
        c.strokeStyle = ink; c.fillStyle = "#f6f8fa";
        c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); c.fill(); c.stroke();
        c.beginPath();
        if (type === "ac") {
          for (let i = 0; i <= 24; i++) {
            const x = -0.5 * r + (i / 24) * r;
            const y = -Math.sin((i / 24) * Math.PI * 2) * 0.32 * r;
            i ? c.lineTo(x, y) : c.moveTo(x, y);
          }
        } else {
          c.moveTo(-0.5 * r, 0); c.lineTo(0.5 * r, 0);
          c.moveTo(0.18 * r, -0.3 * r); c.lineTo(0.5 * r, 0); c.lineTo(0.18 * r, 0.3 * r);
        }
        c.stroke();
        break;
      }
      case "switch": {
        const h = lead(1.6 * u);
        c.strokeStyle = colA;
        c.beginPath(); c.moveTo(-h, 0);
        if (part && !part.closed) c.lineTo(-h + 2 * h * Math.cos(0.5), -2 * h * Math.sin(0.5));
        else c.lineTo(h, 0);
        c.stroke();
        c.fillStyle = ink;
        for (const x of [-h, h]) { c.beginPath(); c.arc(x, 0, lw * 1.3, 0, Math.PI * 2); c.fill(); }
        break;
      }
      case "diode":
      case "led": {
        const h = lead(1.1 * u), t = 0.5 * u;
        const glow = extra.glow || 0;
        if (type === "led" && glow > 0.01) {
          const g = c.createRadialGradient(0, 0, 0, 0, 0, 2.6 * u);
          g.addColorStop(0, `rgba(255, 60, 40, ${0.9 * glow})`);
          g.addColorStop(1, "rgba(255, 60, 40, 0)");
          c.fillStyle = g; c.beginPath(); c.arc(0, 0, 2.6 * u, 0, Math.PI * 2); c.fill();
        }
        c.fillStyle = type === "led" ? `rgb(${Math.round(240 + 15 * glow)}, ${Math.round(200 - 150 * glow)}, ${Math.round(195 - 155 * glow)})` : ink;
        c.strokeStyle = ink;
        c.beginPath(); c.moveTo(-h, -t); c.lineTo(h, 0); c.lineTo(-h, t); c.closePath(); c.fill(); c.stroke();
        c.beginPath(); c.moveTo(h, -t); c.lineTo(h, t); c.stroke();
        if (type === "led") {
          for (const off of [-0.1, 0.35]) {
            const x0 = off * u, y0 = -0.75 * u, x1 = x0 + 0.4 * u, y1 = y0 - 0.4 * u;
            c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1);
            c.moveTo(x1 - 0.18 * u, y1); c.lineTo(x1, y1); c.lineTo(x1, y1 + 0.18 * u); c.stroke();
          }
        }
        break;
      }
    }
  }

  function drawGround(c, A, u, col) {
    c.lineWidth = Math.max(1.5, 2 * Math.min(u / GRID, 1.4));
    c.strokeStyle = col;
    c.beginPath(); c.moveTo(A[0], A[1]); c.lineTo(A[0], A[1] + u * 0.6); c.stroke();
    c.strokeStyle = "#1c2b38";
    for (let i = 0; i < 3; i++) {
      const w = (0.6 - i * 0.2) * u, y = A[1] + u * (0.6 + i * 0.2);
      c.beginPath(); c.moveTo(A[0] - w, y); c.lineTo(A[0] + w, y); c.stroke();
    }
  }

  function glowOf(p) {
    if (!sim) return 0;
    const i = Math.abs(sim.current(p.id));
    if (p.type === "led") return Math.min(1, i / 0.02);
    if (p.type === "lamp") return Math.min(1, (i * i * p.value) / (p.rating || 1));
    return 0;
  }

  function draw(realDt) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawGrid();
    const u = GRID * view.zoom;

    // Smoothly track the circuit's voltage range for colouring.
    let vmax = 1;
    for (const p of parts) {
      vmax = Math.max(vmax, Math.abs(sim.voltageAt(p.a)));
      if (p.type !== "ground") vmax = Math.max(vmax, Math.abs(sim.voltageAt(p.b)));
    }
    vScale += (vmax - vScale) * Math.min(1, realDt * 3);

    // Connection counts for junction and dangling-end markers.
    const conn = new Map();
    for (const p of parts) {
      conn.set(pkey(p.a), (conn.get(pkey(p.a)) || 0) + 1);
      if (p.type !== "ground") conn.set(pkey(p.b), (conn.get(pkey(p.b)) || 0) + 1);
    }

    for (const p of parts) {
      const A = toScreen(p.a);
      if (p.id === selectedId) drawHalo(p, u);
      if (p.type === "ground") { drawGround(ctx, A, u, voltColor(0)); continue; }
      const B = toScreen(p.b);
      const len = Math.hypot(B[0] - A[0], B[1] - A[1]);
      if (len < 1) continue;
      ctx.save();
      ctx.translate((A[0] + B[0]) / 2, (A[1] + B[1]) / 2);
      ctx.rotate(Math.atan2(B[1] - A[1], B[0] - A[0]));
      drawSymbol(ctx, p.type, len, u, voltColor(sim.voltageAt(p.a)), voltColor(sim.voltageAt(p.b)), p, { glow: glowOf(p) });
      ctx.restore();
    }

    // Current dots, travelling a -> b for positive current.
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--current");
    const spacing = Math.max(12, 0.8 * u);
    for (const p of parts) {
      if (p.type === "ground") continue;
      const I = sim.current(p.id);
      const ai = Math.abs(I);
      if (ai < 1e-6) continue;
      const speed = Math.sign(I) * 70 * Math.log10(1 + ai / 1e-3) * Math.min(1, view.zoom + 0.3);
      const ph = ((dotPhase.get(p.id) || 0) + (running ? speed * realDt : 0)) % spacing;
      dotPhase.set(p.id, ph);
      const A = toScreen(p.a), B = toScreen(p.b);
      const len = Math.hypot(B[0] - A[0], B[1] - A[1]);
      if (len < 1) continue;
      const ux = (B[0] - A[0]) / len, uy = (B[1] - A[1]) / len;
      const r = Math.max(1.8, 2.4 * Math.min(view.zoom, 1.3));
      for (let d = ((ph % spacing) + spacing) % spacing; d < len; d += spacing) {
        ctx.beginPath(); ctx.arc(A[0] + ux * d, A[1] + uy * d, r, 0, Math.PI * 2); ctx.fill();
      }
    }

    // Junctions and loose ends.
    for (const [k, n] of conn) {
      const [x, y] = toScreen(k.split(",").map(Number));
      if (n >= 3) {
        ctx.fillStyle = "#1c2b38";
        ctx.beginPath(); ctx.arc(x, y, Math.max(3, 3.5 * view.zoom), 0, Math.PI * 2); ctx.fill();
      } else if (n === 1) {
        ctx.strokeStyle = "#8a99a6"; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(x, y, Math.max(3, 3 * view.zoom), 0, Math.PI * 2); ctx.stroke();
      }
    }

    // Endpoint handles on the selected part.
    const sel = parts.find((p) => p.id === selectedId);
    if (sel && sel.type !== "ground") {
      for (const pt of [sel.a, sel.b]) {
        const [x, y] = toScreen(pt);
        ctx.fillStyle = "#ffffff"; ctx.strokeStyle = "#1f5fbf"; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
    }

    // Ghost cursor for placement tools.
    if (tool !== "select" && hoverPoint && !drag) {
      const [x, y] = toScreen(hoverPoint);
      ctx.strokeStyle = "#1f5fbf"; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.stroke();
    }

    if (!parts.length) {
      ctx.fillStyle = "#52626f";
      ctx.font = `400 16px ${getComputedStyle(document.documentElement).getPropertyValue("--ui-font")}`;
      ctx.textAlign = "center";
      const cx = window.innerWidth > 560 ? (w + 330) / 2 : w / 2;
      ctx.fillText("Pick a part on the left, then drag on the board to place it.", cx, h / 2);
      ctx.textAlign = "start";
    }
  }

  function drawHalo(p, u) {
    const A = toScreen(p.a), B = p.type === "ground" ? toScreen(groundTail(p)) : toScreen(p.b);
    ctx.save();
    ctx.strokeStyle = "rgba(31, 95, 191, 0.18)";
    ctx.lineWidth = Math.max(14, 1.6 * u);
    ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(B[0], B[1]); ctx.stroke();
    ctx.restore();
  }

  // ------------------------------------------------------------- tool icons
  function buildToolbar() {
    const box = $("tools");
    for (const t of TOOL_ORDER) {
      const b = document.createElement("button");
      b.className = "tool";
      b.dataset.tool = t;
      b.setAttribute("aria-pressed", String(t === tool));
      const cv = document.createElement("canvas");
      cv.width = 88; cv.height = 44;
      b.append(cv, document.createTextNode(CATALOG[t].label));
      box.append(b);
      b.addEventListener("click", () => setTool(t));
      paintIcon(cv, t, false);
    }
  }
  function paintIcon(cv, t, inverted) {
    const c = cv.getContext("2d");
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, cv.width, cv.height);
    c.setTransform(2, 0, 0, 2, 0, 0);
    const col = inverted ? "#f6f8fa" : "#1c2b38";
    if (t === "select") {
      c.fillStyle = col;
      c.beginPath(); c.moveTo(17, 3); c.lineTo(17, 19); c.lineTo(21, 15); c.lineTo(24, 21); c.lineTo(26, 20); c.lineTo(23, 14); c.lineTo(28, 14); c.closePath(); c.fill();
      return;
    }
    if (t === "ground") drawGround(c, [22, 4], 14, col);
    else {
      c.save();
      c.translate(22, 11);
      drawSymbol(c, t, 40, 9, col, col, { closed: false }, { glow: 0 });
      c.restore();
    }
    if (inverted) {
      // Re-tint every stroke and fill for the pressed state.
      c.globalCompositeOperation = "source-in";
      c.fillStyle = col; c.fillRect(0, 0, 44, 22);
      c.globalCompositeOperation = "source-over";
    }
  }

  function setTool(t) {
    tool = t;
    document.querySelectorAll(".tool").forEach((b) => {
      const on = b.dataset.tool === t;
      b.setAttribute("aria-pressed", String(on));
      paintIcon(b.querySelector("canvas"), b.dataset.tool, on);
    });
    canvas.style.cursor = t === "select" ? "default" : "crosshair";
  }

  // ------------------------------------------------------------ hit testing
  function partAt(sx, sy) {
    let best = null, bestD = 10;
    for (const p of parts) {
      const A = toScreen(p.a), B = p.type === "ground" ? toScreen(groundTail(p)) : toScreen(p.b);
      const d = distToSegment(sx, sy, A[0], A[1], B[0], B[1]) - (p.type === "wire" ? 0 : 4);
      if (d < bestD) { bestD = d; best = p; }
    }
    return best;
  }
  function handleAt(sx, sy) {
    const sel = parts.find((p) => p.id === selectedId);
    if (!sel || sel.type === "ground") return null;
    for (const end of ["a", "b"]) {
      const [x, y] = toScreen(sel[end]);
      if (Math.hypot(sx - x, sy - y) < 11) return { part: sel, end };
    }
    return null;
  }

  // ----------------------------------------------------------- interaction
  let drag = null;
  let hoverPoint = null;
  const tip = $("tip");

  function pointerPos(e) {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    const [sx, sy] = pointerPos(e);
    const w = snap(toWorld(sx, sy));
    tip.style.display = "none";

    if (tool === "select") {
      const h = handleAt(sx, sy);
      if (h) { pushUndo(); drag = { kind: "handle", ...h, moved: false }; return; }
      const p = partAt(sx, sy);
      if (p) {
        selectedId = p.id;
        refreshInspector();
        drag = { kind: "move", part: p, start: w, a0: p.a.slice(), b0: p.b.slice(), moved: false, undoPushed: false };
        return;
      }
      selectedId = null;
      refreshInspector();
      drag = { kind: "pan", sx, sy, vx: view.x, vy: view.y };
      return;
    }

    pushUndo();
    const base = CATALOG[tool];
    const part = { id: "p" + nextId++, type: tool, a: w, b: w.slice() };
    for (const k of ["value", "freq", "closed", "rating"]) if (base[k] !== undefined) part[k] = base[k];
    parts.push(part);
    selectedId = part.id;
    drag = { kind: "place", part };
    if (tool === "ground") { drag = null; rebuild(); }
  });

  canvas.addEventListener("pointermove", (e) => {
    const [sx, sy] = pointerPos(e);
    const w = snap(toWorld(sx, sy));
    hoverPoint = w;
    if (!drag) { updateTip(e, sx, sy); return; }

    if (drag.kind === "pan") {
      view.x = drag.vx + sx - drag.sx;
      view.y = drag.vy + sy - drag.sy;
    } else if (drag.kind === "place") {
      if (!same(drag.part.b, w)) { drag.part.b = w; rebuild(); }
    } else if (drag.kind === "handle") {
      if (!same(drag.part[drag.end], w)) { drag.part[drag.end] = w; drag.moved = true; rebuild(); }
    } else if (drag.kind === "move") {
      const dx = w[0] - drag.start[0], dy = w[1] - drag.start[1];
      if (dx || dy || drag.moved) {
        if (!drag.undoPushed) { pushUndo(); drag.undoPushed = true; }
        const na = [drag.a0[0] + dx, drag.a0[1] + dy];
        if (!same(na, drag.part.a)) {
          drag.part.a = na;
          drag.part.b = [drag.b0[0] + dx, drag.b0[1] + dy];
          drag.moved = true;
          rebuild();
        }
      }
    }
  });

  const endDrag = () => {
    if (!drag) return;
    if (drag.kind === "place") {
      const p = drag.part;
      if (same(p.a, p.b)) { p.b = [p.a[0] + (p.type === "wire" ? 2 : 4), p.a[1]]; }
      rebuild();
    } else if (drag.kind === "move" && !drag.moved && drag.part.type === "switch") {
      pushUndo();
      drag.part.closed = !drag.part.closed;
      rebuild();
    } else if (drag.kind === "handle" && !drag.moved) {
      undoStack.pop();
    }
    drag = null;
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener("pointerleave", () => { tip.style.display = "none"; hoverPoint = null; });

  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const [sx, sy] = pointerPos(e);
    const before = toWorld(sx, sy);
    view.zoom = Math.max(0.35, Math.min(4, view.zoom * Math.exp(-e.deltaY * 0.0015)));
    view.x = sx - before[0] * GRID * view.zoom;
    view.y = sy - before[1] * GRID * view.zoom;
  }, { passive: false });

  function describe(p) {
    const meta = CATALOG[p.type];
    let name = meta.label;
    if (meta.unit) name += " " + S.formatSI(p.value, meta.unit);
    if (p.type === "ac") name += " at " + S.formatSI(p.freq, "Hz");
    if (p.type === "switch") name += p.closed ? " (closed)" : " (open)";
    return name;
  }
  function readings(p) {
    if (p.type === "ground") return "0 V reference";
    const v = sim.voltageAcross(p), i = sim.current(p.id);
    if (p.type === "wire") return `${S.formatSI(sim.voltageAt(p.a), "V")} to ground, ${S.formatSI(Math.abs(i), "A")}`;
    return `${S.formatSI(v, "V")} across, ${S.formatSI(i, "A")}, ${S.formatSI(Math.abs(v * i), "W")}`;
  }

  function updateTip(e, sx, sy) {
    const p = partAt(sx, sy);
    if (!p || !sim) { tip.style.display = "none"; return; }
    tip.textContent = describe(p) + "\n" + readings(p);
    tip.style.display = "block";
    const tw = tip.offsetWidth;
    tip.style.left = Math.min(e.clientX + 14, window.innerWidth - tw - 8) + "px";
    tip.style.top = e.clientY + 16 + "px";
  }

  window.addEventListener("keydown", (e) => {
    if (e.target.closest && e.target.closest("input, select, textarea")) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); return; }
    if (e.key === "Escape") { setTool("select"); selectedId = null; refreshInspector(); }
    else if ((e.key === "Delete" || e.key === "Backspace") && selectedId) { e.preventDefault(); removeSelected(); }
    else if ((e.key === "r" || e.key === "R") && selectedId) rotateSelected();
    else if (e.code === "Space" && !e.target.closest("button")) { e.preventDefault(); toggleRun(); }
  });

  // ------------------------------------------------------------- inspector
  const insp = $("inspector");
  let inspFor = null;

  function refreshInspector() {
    const p = parts.find((q) => q.id === selectedId);
    insp.hidden = !p;
    if (!p) { inspFor = null; return; }
    $("insp-title").textContent = CATALOG[p.type].label;
    if (inspFor !== p.id) { inspFor = p.id; buildFields(p); }
  }

  function buildFields(p) {
    const box = $("insp-fields");
    box.textContent = "";
    const meta = CATALOG[p.type];
    const addField = (label, key, unit) => {
      const wrap = document.createElement("label");
      wrap.className = "field";
      const span = document.createElement("span");
      span.textContent = label;
      const input = document.createElement("input");
      input.type = "text";
      input.inputMode = "decimal";
      input.value = S.formatSI(p[key], unit).replace(" ", "");
      const err = document.createElement("p");
      err.className = "error";
      input.addEventListener("change", () => {
        const v = S.parseSI(input.value);
        const ok = isFinite(v) && (key === "value" && (p.type === "dc" || p.type === "ac" || p.type === "current") ? true : v > 0);
        input.setAttribute("aria-invalid", String(!ok));
        err.textContent = ok ? "" : `Enter a ${p.type === "dc" || p.type === "current" ? "" : "positive "}number, like 4.7k or 100u.`;
        if (!ok) return;
        pushUndo();
        p[key] = v;
        input.value = S.formatSI(v, unit).replace(" ", "");
        rebuild();
      });
      wrap.append(span, input);
      box.append(wrap, err);
    };
    if (meta.field) addField(meta.field, "value", meta.unit);
    if (p.type === "ac") addField("Frequency", "freq", "Hz");
    if (p.type === "lamp") addField("Full brightness at", "rating", "W");
    if (p.type === "switch") {
      const b = document.createElement("button");
      b.className = "btn";
      b.style.width = "100%";
      b.style.marginBottom = "12px";
      const label = () => (b.textContent = p.closed ? "Open the switch" : "Close the switch");
      label();
      b.addEventListener("click", () => { pushUndo(); p.closed = !p.closed; label(); rebuild(); });
      box.append(b);
    }
    $("plot-i").hidden = p.type === "ground";
    $("plot-v").hidden = p.type === "ground";
    $("rotate").hidden = p.type === "ground";
  }

  function removeSelected() {
    if (!selectedId) return;
    pushUndo();
    parts = parts.filter((p) => p.id !== selectedId);
    for (let i = traces.length - 1; i >= 0; i--) if (traces[i].id === selectedId) traces.splice(i, 1);
    renderLegend();
    selectedId = null;
    rebuild();
  }
  function rotateSelected() {
    const p = parts.find((q) => q.id === selectedId);
    if (!p || p.type === "ground") return;
    pushUndo();
    const dx = p.b[0] - p.a[0], dy = p.b[1] - p.a[1];
    p.b = [p.a[0] - dy, p.a[1] + dx];
    rebuild();
  }
  $("delete").addEventListener("click", removeSelected);
  $("rotate").addEventListener("click", rotateSelected);
  $("plot-v").addEventListener("click", () => selectedId && addTrace(selectedId, "v"));
  $("plot-i").addEventListener("click", () => selectedId && addTrace(selectedId, "i"));

  // ------------------------------------------------------------------ scope
  function addTrace(id, kind) {
    if (traces.some((t) => t.id === id && t.kind === kind)) return;
    if (traces.length >= TRACE_COLORS.length) traces.shift();
    const used = new Set(traces.map((t) => t.color));
    const color = TRACE_COLORS.find((c) => !used.has(c));
    traces.push({ id, kind, color, data: [] });
    renderLegend();
  }
  function renderLegend() {
    const box = $("legend");
    box.textContent = "";
    for (const t of traces) {
      const p = parts.find((q) => q.id === t.id);
      if (!p) continue;
      const b = document.createElement("button");
      b.title = "Remove from scope";
      const sw = document.createElement("i");
      sw.style.background = t.color;
      b.append(sw, document.createTextNode(`${CATALOG[p.type].label} ${t.kind === "v" ? "voltage" : "current"}  ✕`));
      b.addEventListener("click", () => { traces.splice(traces.indexOf(t), 1); renderLegend(); });
      box.append(b);
    }
  }

  function sampleScope() {
    for (const t of traces) {
      const p = parts.find((q) => q.id === t.id);
      if (!p) continue;
      const val = t.kind === "v" ? sim.voltageAcross(p) : sim.current(p.id);
      t.data.push([sim.time, val]);
      const cutoff = sim.time - scopeWindow() * 1.05;
      while (t.data.length && t.data[0][0] < cutoff) t.data.shift();
    }
  }
  const scopeWindow = () => simRate * 4;

  function drawScope() {
    const sc = $("scope"), c = sc.getContext("2d");
    const w = sc.clientWidth, h = sc.clientHeight;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    c.strokeStyle = "rgba(143, 161, 174, 0.16)";
    c.lineWidth = 1;
    c.beginPath();
    for (let i = 1; i < 10; i++) { const x = Math.round((i * w) / 10) + 0.5; c.moveTo(x, 0); c.lineTo(x, h); }
    for (let i = 1; i < 4; i++) { const y = Math.round((i * h) / 4) + 0.5; c.moveTo(0, y); c.lineTo(w, y); }
    c.stroke();
    c.strokeStyle = "rgba(143, 161, 174, 0.4)";
    c.beginPath(); c.moveTo(0, h / 2 + 0.5); c.lineTo(w, h / 2 + 0.5); c.stroke();

    const win = scopeWindow(), tEnd = sim.time, tStart = tEnd - win;
    $("scope-window").textContent = S.formatSI(win, "s") + " across";
    c.font = `500 11px ${getComputedStyle(document.documentElement).getPropertyValue("--ui-font")}`;
    let labelY = 14;
    for (const t of traces) {
      let peak = 1e-12;
      for (const [, v] of t.data) peak = Math.max(peak, Math.abs(v));
      const scale = niceCeil(peak);
      c.strokeStyle = t.color;
      c.lineWidth = 1.8;
      c.beginPath();
      let started = false;
      for (const [tt, v] of t.data) {
        if (tt < tStart) continue;
        const x = ((tt - tStart) / win) * w, y = h / 2 - (v / scale) * (h / 2 - 6);
        started ? c.lineTo(x, y) : c.moveTo(x, y);
        started = true;
      }
      c.stroke();
      c.fillStyle = t.color;
      const last = t.data.length ? t.data[t.data.length - 1][1] : 0;
      c.fillText(`${S.formatSI(last, t.kind === "v" ? "V" : "A")}  (±${S.formatSI(scale, t.kind === "v" ? "V" : "A")})`, 8, labelY);
      labelY += 14;
    }
  }
  function niceCeil(v) {
    const e = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 2, 5, 10]) if (v <= m * e * 1.0001) return m * e;
    return 10 * e;
  }

  // --------------------------------------------------------------- controls
  const speedEl = $("speed");
  const rateFromSlider = (s) => 0.002 * Math.pow(10, (s / 100) * Math.log10(1 / 0.002));
  const sliderFromRate = (r) => (Math.log10(r / 0.002) / Math.log10(1 / 0.002)) * 100;
  function setRate(r) {
    simRate = r;
    speedEl.value = String(Math.round(sliderFromRate(r)));
    $("o-speed").textContent = S.formatSI(r, "s") + " per second";
  }
  speedEl.addEventListener("input", () => setRate(rateFromSlider(+speedEl.value)));

  function toggleRun() {
    running = !running;
    $("run").textContent = running ? "Pause" : "Run";
  }
  $("run").addEventListener("click", toggleRun);
  $("reset").addEventListener("click", restart);
  $("undo").addEventListener("click", undo);
  $("clear").addEventListener("click", () => { pushUndo(); parts = []; selectedId = null; traces.length = 0; renderLegend(); rebuild(); });

  $("share").addEventListener("click", async () => {
    const url = location.href.split("#")[0] + "#c=" + encode(parts);
    history.replaceState(null, "", url);
    const btn = $("share");
    try { await navigator.clipboard.writeText(url); btn.textContent = "Link copied"; }
    catch (e) { btn.textContent = "Link in address bar"; }
    setTimeout(() => (btn.textContent = "Copy link"), 1800);
  });

  const exampleEl = $("example");
  for (const name of Object.keys(EXAMPLES)) {
    const o = document.createElement("option");
    o.textContent = name;
    exampleEl.append(o);
  }
  exampleEl.addEventListener("change", () => {
    if (parts.length) pushUndo();
    const ex = EXAMPLES[exampleEl.value];
    loadParts(ex.parts, ex.plots, ex.rate);
  });

  const panel = $("panel"), collapse = $("collapse");
  collapse.addEventListener("click", () => {
    const collapsed = panel.classList.toggle("collapsed");
    collapse.textContent = collapsed ? "+" : "–";
    collapse.setAttribute("aria-expanded", String(!collapsed));
    collapse.title = collapsed ? "Show controls" : "Hide controls";
  });

  // -------------------------------------------------------------------- loop
  let last = performance.now();
  let statusEl = $("status");
  function frame(now) {
    const realDt = Math.min((now - last) / 1000, 0.1);
    last = now;
    if (running && parts.length) {
      const want = Math.round((simRate * realDt) / DT);
      const steps = Math.min(want, MAX_STEPS_PER_FRAME);
      throttled = want > MAX_STEPS_PER_FRAME * 1.05;
      const per = Math.max(1, Math.floor(steps / 8));
      for (let i = 0; i < steps; i++) {
        if (!sim.step()) break;
        if (i % per === 0) sampleScope();
      }
    }
    let status = "";
    if (sim && sim.singular) status = "This circuit has no single solution, often two batteries shorted together or a battery short-circuited by a wire. Remove the short to continue.";
    else if (sim && !sim.converged) status = "The diode equations did not fully settle this step; results may wobble. Try a slower speed.";
    else if (throttled) status = "Running slower than the chosen speed to keep the page smooth.";
    if (statusEl.textContent !== status) statusEl.textContent = status;

    $("simtime").textContent = S.formatSI(sim.time, "s");
    draw(realDt);
    drawScope();
    requestAnimationFrame(frame);
  }

  // ------------------------------------------------------------------- boot
  window.addEventListener("resize", resize);
  resize();
  buildToolbar();
  setRate(simRate);

  let loaded = false;
  const hash = location.hash.match(/#c=(.+)$/);
  if (hash) {
    try { loadParts(decode(hash[1]), [], 0.05); loaded = true; } catch (e) { /* bad link: fall back */ }
  }
  if (!loaded) {
    const first = Object.keys(EXAMPLES)[0];
    exampleEl.value = first;
    loadParts(EXAMPLES[first].parts, EXAMPLES[first].plots, EXAMPLES[first].rate);
  }
  renderLegend();
  requestAnimationFrame(frame);

  // Exposed for automated smoke tests only.
  window.__circuit = { get parts() { return parts; }, get sim() { return sim; }, loadExample: (n) => { exampleEl.value = n; exampleEl.dispatchEvent(new Event("change")); } };
})();
