/* Terrain Forge renderer: one WebGL2 mesh, hand-written matrices, orbit camera. */
(function () {
  "use strict";
  const T = window.Terrain;
  const $ = (id) => document.getElementById(id);
  const canvas = $("view");
  const gl = canvas.getContext("webgl2", { antialias: true, preserveDrawingBuffer: true });
  if (!gl) { $("fallback").classList.add("show"); $("panel").hidden = true; return; }

  const N = 192;                 // vertices per side
  const SPAN = 2;                // world size of the map (x and z in [-1, 1])
  const params = { seed: 2024, scale: 3, ridged: 0.55, island: 0.6, height: 0.34, water: 0.22 };
  const erosion = { running: false, done: 0, target: 0, moved: 0 };
  let heights = null, base = null;
  let dirty = true;

  // ------------------------------------------------------------------ shaders
  const VS = `#version 300 es
  in vec2 aXZ; in float aH; in vec3 aN;
  uniform mat4 uVP; uniform float uHeight;
  out vec3 vN; out vec3 vPos; out float vH;
  void main() {
    vec3 p = vec3(aXZ.x, aH * uHeight, aXZ.y);
    vN = aN; vPos = p; vH = aH;
    gl_Position = uVP * vec4(p, 1.0);
  }`;
  const FS = `#version 300 es
  precision highp float;
  in vec3 vN; in vec3 vPos; in float vH;
  uniform vec3 uSun; uniform vec3 uEye; uniform float uWater; uniform float uHeight;
  out vec4 fragColor;
  void main() {
    vec3 n = normalize(vN);
    float slope = 1.0 - n.y;
    vec3 sand  = vec3(0.78, 0.70, 0.52);
    vec3 grass = vec3(0.32, 0.45, 0.22);
    vec3 forest= vec3(0.17, 0.30, 0.16);
    vec3 rock  = vec3(0.47, 0.42, 0.37);
    vec3 snow  = vec3(0.95, 0.96, 0.98);
    vec3 c = mix(sand, grass, smoothstep(uWater + 0.005, uWater + 0.04, vH));
    c = mix(c, forest, smoothstep(0.30, 0.45, vH) * (1.0 - smoothstep(0.55, 0.72, vH)));
    c = mix(c, rock, smoothstep(0.16, 0.40, slope) + smoothstep(0.66, 0.82, vH) * 0.4);
    float snowLine = smoothstep(0.76, 0.88, vH + (n.y - 0.7) * 0.15);
    c = mix(c, snow, snowLine);

    float diff = clamp(dot(n, normalize(uSun)), 0.0, 1.0);
    float sky = 0.5 + 0.5 * n.y;
    vec3 col = c * (vec3(1.0, 0.93, 0.82) * diff * 1.05 + vec3(0.50, 0.55, 0.60) * sky * 0.50);

    float d = length(uEye - vPos);
    float fog = 1.0 - exp(-d * d * 0.012);
    col = mix(col, vec3(0.62, 0.74, 0.82), fog);
    fragColor = vec4(col, 1.0);
  }`;
  const WVS = `#version 300 es
  in vec2 aXZ; uniform mat4 uVP; uniform float uLevel; out vec3 vPos;
  void main() { vPos = vec3(aXZ.x, uLevel, aXZ.y); gl_Position = uVP * vec4(vPos, 1.0); }`;
  const WFS = `#version 300 es
  precision highp float;
  in vec3 vPos; uniform vec3 uEye; uniform vec3 uSun; out vec4 fragColor;
  void main() {
    vec3 v = normalize(uEye - vPos);
    float fres = pow(1.0 - clamp(v.y, 0.0, 1.0), 3.0);
    vec3 deep = vec3(0.08, 0.28, 0.38), sky = vec3(0.62, 0.76, 0.86);
    vec3 col = mix(deep, sky, 0.25 + 0.7 * fres);
    vec3 h = normalize(v + normalize(uSun));
    col += pow(max(h.y, 0.0), 220.0) * 0.8;
    float d = length(uEye - vPos);
    col = mix(col, vec3(0.62, 0.74, 0.82), 1.0 - exp(-d * d * 0.012));
    fragColor = vec4(col, 0.80 + 0.15 * fres);
  }`;

  function program(vsSrc, fsSrc) {
    const mk = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, vsSrc)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) { const n = gl.getActiveUniform(p, i).name; u[n] = gl.getUniformLocation(p, n); }
    return { p, u, loc: (n) => gl.getAttribLocation(p, n) };
  }
  const land = program(VS, FS), sea = program(WVS, WFS);

  // ------------------------------------------------------------------ buffers
  const xz = new Float32Array(N * N * 2);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { xz[(y * N + x) * 2] = (x / (N - 1) - 0.5) * SPAN; xz[(y * N + x) * 2 + 1] = (y / (N - 1) - 0.5) * SPAN; }
  const idx = new Uint32Array((N - 1) * (N - 1) * 6);
  { let k = 0; for (let y = 0; y < N - 1; y++) for (let x = 0; x < N - 1; x++) { const i = y * N + x; idx.set([i, i + N, i + 1, i + 1, i + N, i + N + 1], k); k += 6; } }

  const vaoLand = gl.createVertexArray();
  gl.bindVertexArray(vaoLand);
  const bufXZ = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bufXZ); gl.bufferData(gl.ARRAY_BUFFER, xz, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(land.loc("aXZ")); gl.vertexAttribPointer(land.loc("aXZ"), 2, gl.FLOAT, false, 0, 0);
  const bufH = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bufH); gl.bufferData(gl.ARRAY_BUFFER, N * N * 4, gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(land.loc("aH")); gl.vertexAttribPointer(land.loc("aH"), 1, gl.FLOAT, false, 0, 0);
  const bufN = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bufN); gl.bufferData(gl.ARRAY_BUFFER, N * N * 12, gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(land.loc("aN")); gl.vertexAttribPointer(land.loc("aN"), 3, gl.FLOAT, false, 0, 0);
  const bufI = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bufI); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);

  const vaoSea = gl.createVertexArray();
  gl.bindVertexArray(vaoSea);
  const quad = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1].map((v) => v * (SPAN / 2)));
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(sea.loc("aXZ")); gl.vertexAttribPointer(sea.loc("aXZ"), 2, gl.FLOAT, false, 0, 0);

  function upload() {
    gl.bindBuffer(gl.ARRAY_BUFFER, bufH); gl.bufferSubData(gl.ARRAY_BUFFER, 0, heights);
    // Normals use world-scale relief: height * (N-1)/SPAN converts to per-cell units.
    const nm = T.normals(heights, N, params.height * (SPAN / 1));
    gl.bindBuffer(gl.ARRAY_BUFFER, bufN); gl.bufferSubData(gl.ARRAY_BUFFER, 0, nm);
    dirty = false;
  }

  // ------------------------------------------------------------------ matrices
  const mul = (a, b) => { const o = new Float32Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; } return o; };
  const perspective = (fov, asp, n, f) => { const t = 1 / Math.tan(fov / 2); return new Float32Array([t / asp, 0, 0, 0, 0, t, 0, 0, 0, 0, (f + n) / (n - f), -1, 0, 0, (2 * f * n) / (n - f), 0]); };
  function lookAt(e, c, up) {
    let z = [e[0] - c[0], e[1] - c[1], e[2] - c[2]]; const zl = Math.hypot(...z); z = z.map((v) => v / zl);
    let x = [up[1] * z[2] - up[2] * z[1], up[2] * z[0] - up[0] * z[2], up[0] * z[1] - up[1] * z[0]]; const xl = Math.hypot(...x); x = x.map((v) => v / xl);
    const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -(x[0] * e[0] + x[1] * e[1] + x[2] * e[2]), -(y[0] * e[0] + y[1] * e[1] + y[2] * e[2]), -(z[0] * e[0] + z[1] * e[1] + z[2] * e[2]), 1]);
  }

  // -------------------------------------------------------------------- camera
  const cam = { yaw: 0.8, pitch: 0.55, dist: 2.7 };
  let spin = true;
  const pointers = new Map();
  let pinch = 0;
  canvas.addEventListener("pointerdown", (e) => { canvas.setPointerCapture(e.pointerId); pointers.set(e.pointerId, [e.clientX, e.clientY]); canvas.classList.add("dragging"); $("hint").style.opacity = 0; });
  canvas.addEventListener("pointermove", (e) => {
    const prev = pointers.get(e.pointerId); if (!prev) return;
    const cur = [e.clientX, e.clientY]; pointers.set(e.pointerId, cur);
    if (pointers.size === 1) {
      cam.yaw -= (cur[0] - prev[0]) * 0.006;
      cam.pitch = Math.max(0.08, Math.min(1.5, cam.pitch + (cur[1] - prev[1]) * 0.006));
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()]; const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinch) cam.dist = Math.max(1.4, Math.min(6, cam.dist * (pinch / d))); pinch = d;
    }
  });
  const up = (e) => { pointers.delete(e.pointerId); pinch = 0; if (!pointers.size) canvas.classList.remove("dragging"); };
  canvas.addEventListener("pointerup", up); canvas.addEventListener("pointercancel", up);
  canvas.addEventListener("wheel", (e) => { e.preventDefault(); cam.dist = Math.max(1.4, Math.min(6, cam.dist * Math.exp(e.deltaY * 0.001))); }, { passive: false });

  // --------------------------------------------------------------- terrain state
  function build() {
    base = T.generate(N, { seed: params.seed, scale: params.scale, ridged: params.ridged, island: params.island });
    heights = new Float32Array(base);
    erosion.done = 0; erosion.moved = 0; erosion.running = false;
    $("rain").textContent = "Start erosion";
    dirty = true;
  }
  const dropTarget = () => Math.round(Math.pow(10, 3 + (+$("drops").value / 100) * 3.0)); // 1k .. 1M
  function updateLabels() {
    $("o-scale").textContent = params.scale.toFixed(1);
    $("o-ridged").textContent = Math.round(params.ridged * 100) + "%";
    $("o-island").textContent = Math.round(params.island * 100) + "%";
    $("o-height").textContent = params.height.toFixed(2);
    $("o-water").textContent = params.water.toFixed(2);
    $("o-drops").textContent = dropTarget().toLocaleString("en-US");
    erosion.target = dropTarget();
  }

  const regen = (key, id, fmt) => $(id).addEventListener("input", () => { params[key] = parseFloat($(id).value); updateLabels(); if (key !== "height" && key !== "water") build(); else dirty = true; });
  regen("scale", "scale"); regen("ridged", "ridged"); regen("island", "island"); regen("height", "height"); regen("water", "water");
  $("drops").addEventListener("input", updateLabels);
  $("seed").addEventListener("change", () => { const v = parseInt($("seed").value, 10); params.seed = Number.isFinite(v) ? v : 1; $("seed").value = params.seed; build(); });
  $("reroll").addEventListener("click", () => { params.seed = Math.floor(Math.random() * 100000); $("seed").value = params.seed; build(); });
  $("reset").addEventListener("click", build);
  $("rain").addEventListener("click", () => {
    if (erosion.done >= erosion.target) { erosion.done = 0; }
    erosion.running = !erosion.running;
    $("rain").textContent = erosion.running ? "Pause erosion" : "Resume erosion";
  });
  $("relax").addEventListener("click", () => { T.thermal(heights, N, 12, 0.012, 0.5); dirty = true; });
  $("spin").addEventListener("change", (e) => { spin = e.target.checked; });
  $("png").addEventListener("click", () => canvas.toBlob((b) => { const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = "terrain-forge.png"; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); }));
  const panel = $("panel"), collapse = $("collapse");
  collapse.addEventListener("click", () => { const c = panel.classList.toggle("collapsed"); collapse.textContent = c ? "+" : "–"; collapse.setAttribute("aria-expanded", String(!c)); });

  // ----------------------------------------------------------------------- loop
  let last = performance.now(), frames = 0, acc = 0, seedCounter = 1;
  function frame(now) {
    const dt = Math.min((now - last) / 1000, 0.1); last = now;
    if (erosion.running) {
      const batch = Math.min(erosion.target - erosion.done, 6000);
      if (batch > 0) {
        const r = T.erode(heights, N, batch, params.seed * 7919 + seedCounter++, { maxLifetime: 48 });
        erosion.done += batch; erosion.moved += r.eroded; dirty = true;
      }
      if (erosion.done >= erosion.target) { erosion.running = false; $("rain").textContent = "Run again"; }
      $("bar").style.width = Math.min(100, (erosion.done / erosion.target) * 100) + "%";
      $("s-drops").textContent = erosion.done.toLocaleString("en-US");
      $("s-moved").textContent = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(erosion.moved * params.height * 1000) + " m³";
    } else if (erosion.done === 0) { $("bar").style.width = "0%"; $("s-drops").textContent = "0"; $("s-moved").textContent = "0"; }

    if (dirty) upload();
    if (spin && !pointers.size) cam.yaw += dt * 0.08;

    const w = canvas.clientWidth, h = canvas.clientHeight, dpr = Math.min(devicePixelRatio || 1, 2);
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) { canvas.width = Math.floor(w * dpr); canvas.height = Math.floor(h * dpr); }
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0.62, 0.74, 0.82, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);

    const target = [0, params.height * 0.25, 0];
    const eye = [target[0] + Math.sin(cam.yaw) * Math.cos(cam.pitch) * cam.dist, target[1] + Math.sin(cam.pitch) * cam.dist, target[2] + Math.cos(cam.yaw) * Math.cos(cam.pitch) * cam.dist];
    // Shift the view right on wide screens so the panel doesn't cover the terrain.
    const vp = mul(perspective(0.9, w / h, 0.05, 30), lookAt(eye, target, [0, 1, 0]));
    const sun = [0.55, 0.75, 0.35];

    gl.useProgram(land.p);
    gl.uniformMatrix4fv(land.u.uVP, false, vp);
    gl.uniform1f(land.u.uHeight, params.height); gl.uniform1f(land.u.uWater, params.water);
    gl.uniform3fv(land.u.uSun, sun); gl.uniform3fv(land.u.uEye, eye);
    gl.bindVertexArray(vaoLand);
    gl.drawElements(gl.TRIANGLES, idx.length, gl.UNSIGNED_INT, 0);

    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(sea.p);
    gl.uniformMatrix4fv(sea.u.uVP, false, vp);
    gl.uniform1f(sea.u.uLevel, params.water * params.height);
    gl.uniform3fv(sea.u.uEye, eye); gl.uniform3fv(sea.u.uSun, sun);
    gl.bindVertexArray(vaoSea);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND);

    frames++; acc += dt;
    if (acc > 0.5) { $("fps").textContent = Math.round(frames / acc) + " fps"; frames = 0; acc = 0; }
    requestAnimationFrame(frame);
  }

  updateLabels();
  build();
  requestAnimationFrame(frame);
  window.__terrain = { params, erosion, get heights() { return heights; } };
})();
