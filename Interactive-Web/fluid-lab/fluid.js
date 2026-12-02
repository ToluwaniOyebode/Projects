/*
 * Fluid Lab: a real-time incompressible fluid solver in WebGL2.
 *
 * Every frame runs the classic "stable fluids" pipeline (Stam, 1999) as a
 * chain of full-screen fragment-shader passes over floating-point textures:
 *
 *   curl -> vorticity confinement -> divergence -> pressure (Jacobi) ->
 *   subtract pressure gradient -> advect velocity -> advect dye -> display
 *
 * Velocity lives on a coarse grid (64–256 cells on the short side); dye lives
 * on a finer texture so the picture stays sharp. An optional circular obstacle
 * is enforced inside each pass as a no-penetration boundary.
 */
(function () {
  "use strict";

  const canvas = document.getElementById("sim");
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true });
  if (!gl || !gl.getExtension("EXT_color_buffer_float")) {
    document.getElementById("fallback").classList.add("show");
    document.getElementById("panel").hidden = true;
    return;
  }
  gl.getExtension("OES_texture_float_linear");

  // ---------------------------------------------------------------- settings
  const config = {
    simRes: 128,
    dyeRes: 1024,
    curl: 28,
    velocityDissipation: 0.2,
    dyeDissipation: 0.6,
    pressureIters: 24,
    pressureDecay: 0.8,
    radius: 0.25,
    splatForce: 6000,
    view: 0,
    palette: "ink",
    paused: false,
    auto: true,
  };

  const obstacle = { on: false, x: 0.5, y: 0.5, r: 0.09 };

  // ----------------------------------------------------------------- shaders
  const VERT = `#version 300 es
  in vec2 aPos;
  uniform vec2 texel;
  out vec2 vUv, vL, vR, vT, vB;
  void main() {
    vUv = aPos * 0.5 + 0.5;
    vL = vUv - vec2(texel.x, 0.0);
    vR = vUv + vec2(texel.x, 0.0);
    vT = vUv + vec2(0.0, texel.y);
    vB = vUv - vec2(0.0, texel.y);
    gl_Position = vec4(aPos, 0.0, 1.0);
  }`;

  // Shared fragment prelude: precision, varyings and the obstacle test.
  const PRE = `#version 300 es
  precision highp float;
  precision highp sampler2D;
  in vec2 vUv, vL, vR, vT, vB;
  out vec4 fragColor;
  uniform vec3 obstacle;   // xy = centre in uv, z = radius in short-side units (0 = off)
  uniform float aspect;    // width / height
  bool solid(vec2 uv) {
    if (obstacle.z <= 0.0) return false;
    vec2 d = uv - obstacle.xy;
    d.x *= aspect;
    return dot(d, d) < obstacle.z * obstacle.z;
  }
  `;

  const FRAG = {
    copy: PRE + `
    uniform sampler2D src;
    void main() { fragColor = texture(src, vUv); }`,

    clear: PRE + `
    uniform sampler2D src;
    uniform float value;
    void main() { fragColor = value * texture(src, vUv); }`,

    splat: PRE + `
    uniform sampler2D target;
    uniform vec2 point;
    uniform vec3 color;
    uniform float radius;
    void main() {
      vec2 p = vUv - point;
      p.x *= aspect;
      vec3 splat = exp(-dot(p, p) / radius) * color;
      fragColor = vec4(texture(target, vUv).xyz + splat, 1.0);
    }`,

    advect: PRE + `
    uniform sampler2D velocity;
    uniform sampler2D source;
    uniform vec2 simTexel;
    uniform float dt;
    uniform float dissipation;
    void main() {
      if (solid(vUv)) { fragColor = vec4(0.0); return; }
      vec2 coord = vUv - dt * texture(velocity, vUv).xy * simTexel;
      fragColor = texture(source, coord) / (1.0 + dissipation * dt);
    }`,

    curl: PRE + `
    uniform sampler2D velocity;
    void main() {
      float L = texture(velocity, vL).y;
      float R = texture(velocity, vR).y;
      float T = texture(velocity, vT).x;
      float B = texture(velocity, vB).x;
      fragColor = vec4(0.5 * (R - L - T + B), 0.0, 0.0, 1.0);
    }`,

    vorticity: PRE + `
    uniform sampler2D velocity;
    uniform sampler2D curl;
    uniform float strength;
    uniform float dt;
    void main() {
      float L = texture(curl, vL).x;
      float R = texture(curl, vR).x;
      float T = texture(curl, vT).x;
      float B = texture(curl, vB).x;
      float C = texture(curl, vUv).x;
      vec2 force = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
      force /= length(force) + 1e-4;
      force *= strength * C;
      force.y *= -1.0;
      vec2 vel = texture(velocity, vUv).xy + force * dt;
      fragColor = vec4(clamp(vel, -1000.0, 1000.0), 0.0, 1.0);
    }`,

    // Walls and the obstacle reflect the normal velocity component.
    divergence: PRE + `
    uniform sampler2D velocity;
    void main() {
      vec2 C = texture(velocity, vUv).xy;
      float L = texture(velocity, vL).x;
      float R = texture(velocity, vR).x;
      float T = texture(velocity, vT).y;
      float B = texture(velocity, vB).y;
      if (vL.x < 0.0 || solid(vL)) L = -C.x;
      if (vR.x > 1.0 || solid(vR)) R = -C.x;
      if (vT.y > 1.0 || solid(vT)) T = -C.y;
      if (vB.y < 0.0 || solid(vB)) B = -C.y;
      fragColor = vec4(0.5 * (R - L + T - B), 0.0, 0.0, 1.0);
    }`,

    // One Jacobi iteration of the pressure Poisson equation (Neumann walls).
    pressure: PRE + `
    uniform sampler2D pressure;
    uniform sampler2D divergence;
    void main() {
      float C = texture(pressure, vUv).x;
      float L = solid(vL) ? C : texture(pressure, vL).x;
      float R = solid(vR) ? C : texture(pressure, vR).x;
      float T = solid(vT) ? C : texture(pressure, vT).x;
      float B = solid(vB) ? C : texture(pressure, vB).x;
      float div = texture(divergence, vUv).x;
      fragColor = vec4((L + R + B + T - div) * 0.25, 0.0, 0.0, 1.0);
    }`,

    gradient: PRE + `
    uniform sampler2D pressure;
    uniform sampler2D velocity;
    void main() {
      if (solid(vUv)) { fragColor = vec4(0.0); return; }
      float C = texture(pressure, vUv).x;
      float L = solid(vL) ? C : texture(pressure, vL).x;
      float R = solid(vR) ? C : texture(pressure, vR).x;
      float T = solid(vT) ? C : texture(pressure, vT).x;
      float B = solid(vB) ? C : texture(pressure, vB).x;
      vec2 vel = texture(velocity, vUv).xy - 0.5 * vec2(R - L, T - B);
      fragColor = vec4(vel, 0.0, 1.0);
    }`,

    display: PRE + `
    uniform sampler2D dye;
    uniform sampler2D velocity;
    uniform sampler2D pressure;
    uniform sampler2D curl;
    uniform vec2 dyeTexel;
    uniform int mode;

    vec3 diverging(float v) {
      // cool blue -> near-black -> warm orange
      vec3 neg = vec3(0.20, 0.45, 1.00);
      vec3 pos = vec3(1.00, 0.55, 0.18);
      float a = clamp(abs(v), 0.0, 1.0);
      return mix(vec3(0.02, 0.025, 0.035), v < 0.0 ? neg : pos, sqrt(a));
    }
    vec3 hue(float h) {
      return clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
    }

    void main() {
      vec3 c;
      if (mode == 0) {
        c = texture(dye, vUv).rgb;
        // Fake relief lighting from the dye's brightness gradient.
        float l = length(texture(dye, vUv - vec2(dyeTexel.x, 0.0)).rgb);
        float r = length(texture(dye, vUv + vec2(dyeTexel.x, 0.0)).rgb);
        float t = length(texture(dye, vUv + vec2(0.0, dyeTexel.y)).rgb);
        float b = length(texture(dye, vUv - vec2(0.0, dyeTexel.y)).rgb);
        vec3 n = normalize(vec3(l - r, b - t, 0.35));
        float diffuse = clamp(dot(n, normalize(vec3(-0.4, 0.6, 0.7))) + 0.55, 0.65, 1.25);
        c = (1.0 - exp(-c * 2.4)) * diffuse;
      } else if (mode == 1) {
        vec2 v = texture(velocity, vUv).xy;
        float speed = length(v);
        float ang = atan(v.y, v.x) / 6.2831853 + 0.5;
        c = hue(ang) * (1.0 - exp(-speed * 0.012));
      } else if (mode == 2) {
        c = diverging(texture(pressure, vUv).x * 0.08);
      } else {
        c = diverging(texture(curl, vUv).x * 0.02);
      }

      if (obstacle.z > 0.0) {
        vec2 d = vUv - obstacle.xy;
        d.x *= aspect;
        float dist = length(d) - obstacle.z;
        float ring = smoothstep(0.004, 0.0, abs(dist + 0.002));
        if (dist < 0.0) c = mix(vec3(0.86, 0.89, 0.92), vec3(0.72, 0.76, 0.80), -dist / obstacle.z);
        c = mix(c, vec3(1.0), ring * 0.8);
      }
      fragColor = vec4(c, 1.0);
    }`,
  };

  // ------------------------------------------------------- GL plumbing
  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }

  const vs = compile(gl.VERTEX_SHADER, VERT);
  function program(fragSrc) {
    const p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fragSrc));
    gl.bindAttribLocation(p, 0, "aPos");
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const uniforms = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(p, i).name;
      uniforms[name] = gl.getUniformLocation(p, name);
    }
    return { p, u: uniforms };
  }

  const progs = {};
  for (const k of Object.keys(FRAG)) progs[k] = program(FRAG[k]);

  // One big triangle-strip quad.
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  function createTarget(w, h, internal, format, filter) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, gl.HALF_FLOAT, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { tex, fbo, w, h, texel: [1 / w, 1 / h] };
  }

  function createDouble(w, h, internal, format, filter) {
    let a = createTarget(w, h, internal, format, filter);
    let b = createTarget(w, h, internal, format, filter);
    return {
      w, h, texel: a.texel,
      get read() { return a; },
      get write() { return b; },
      swap() { const t = a; a = b; b = t; },
    };
  }

  function destroy(t) {
    if (!t) return;
    for (const x of t.read ? [t.read, t.write] : [t]) {
      gl.deleteTexture(x.tex);
      gl.deleteFramebuffer(x.fbo);
    }
  }

  // Bind textures to consecutive units and set common uniforms.
  function use(prog, texel, textures) {
    gl.useProgram(prog.p);
    const u = prog.u;
    if (u.texel) gl.uniform2fv(u.texel, texel);
    if (u.aspect) gl.uniform1f(u.aspect, canvas.width / canvas.height);
    if (u.obstacle) gl.uniform3f(u.obstacle, obstacle.x, obstacle.y, obstacle.on ? obstacle.r : 0);
    let unit = 0;
    for (const name in textures || {}) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, textures[name].tex);
      gl.uniform1i(u[name], unit++);
    }
    return u;
  }

  function blit(target) {
    if (target) {
      gl.viewport(0, 0, target.w, target.h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    } else {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  // ------------------------------------------------------- simulation state
  let velocity, dye, pressure, divergence, curl;

  function gridSize(res) {
    let aspect = canvas.width / canvas.height;
    if (aspect < 1) aspect = 1 / aspect;
    const min = Math.round(res), max = Math.round(res * aspect);
    return canvas.width > canvas.height ? [max, min] : [min, max];
  }

  function resample(old, w, h, internal, format, filter) {
    const next = createDouble(w, h, internal, format, filter);
    if (old) {
      use(progs.copy, next.texel, { src: old.read });
      blit(next.write);
      next.swap();
      destroy(old);
    }
    return next;
  }

  function initTargets() {
    const [sw, sh] = gridSize(config.simRes);
    const [dw, dh] = gridSize(Math.min(config.dyeRes, Math.max(canvas.width, canvas.height) / 1.0));
    const L = gl.LINEAR;
    dye = resample(dye, dw, dh, gl.RGBA16F, gl.RGBA, L);
    velocity = resample(velocity, sw, sh, gl.RG16F, gl.RG, L);
    destroy(pressure); destroy(divergence); destroy(curl);
    pressure = createDouble(sw, sh, gl.R16F, gl.RED, gl.NEAREST);
    divergence = createTarget(sw, sh, gl.R16F, gl.RED, gl.NEAREST);
    curl = createTarget(sw, sh, gl.R16F, gl.RED, gl.NEAREST);
    document.getElementById("grid").textContent = `${sw}×${sh}`;
    document.getElementById("dyeres").textContent = `${dw}×${dh}`;
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
    const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
    if (w === canvas.width && h === canvas.height && velocity) return false;
    canvas.width = w;
    canvas.height = h;
    initTargets();
    return true;
  }

  // ------------------------------------------------------------- the solver
  function step(dt) {
    gl.disable(gl.BLEND);
    const t = velocity.texel;

    let u = use(progs.curl, t, { velocity: velocity.read });
    blit(curl);

    u = use(progs.vorticity, t, { velocity: velocity.read, curl });
    gl.uniform1f(u.strength, config.curl);
    gl.uniform1f(u.dt, dt);
    blit(velocity.write); velocity.swap();

    use(progs.divergence, t, { velocity: velocity.read });
    blit(divergence);

    u = use(progs.clear, t, { src: pressure.read });
    gl.uniform1f(u.value, config.pressureDecay);
    blit(pressure.write); pressure.swap();

    for (let i = 0; i < config.pressureIters; i++) {
      use(progs.pressure, t, { pressure: pressure.read, divergence });
      blit(pressure.write); pressure.swap();
    }

    use(progs.gradient, t, { pressure: pressure.read, velocity: velocity.read });
    blit(velocity.write); velocity.swap();

    u = use(progs.advect, t, { velocity: velocity.read, source: velocity.read });
    gl.uniform2fv(u.simTexel, t);
    gl.uniform1f(u.dt, dt);
    gl.uniform1f(u.dissipation, config.velocityDissipation);
    blit(velocity.write); velocity.swap();

    u = use(progs.advect, dye.texel, { velocity: velocity.read, source: dye.read });
    gl.uniform2fv(u.simTexel, t);
    gl.uniform1f(u.dt, dt);
    gl.uniform1f(u.dissipation, config.dyeDissipation);
    blit(dye.write); dye.swap();
  }

  function render() {
    const u = use(progs.display, [1 / canvas.width, 1 / canvas.height], {
      dye: dye.read, velocity: velocity.read, pressure: pressure.read, curl,
    });
    gl.uniform2fv(u.dyeTexel, dye.texel);
    gl.uniform1i(u.mode, config.view);
    blit(null);
  }

  function splat(x, y, dx, dy, color) {
    const aspect = canvas.width / canvas.height;
    const r = (config.radius / 100) * (aspect > 1 ? aspect : 1);

    let u = use(progs.splat, velocity.texel, { target: velocity.read });
    gl.uniform2f(u.point, x, y);
    gl.uniform3f(u.color, dx, dy, 0);
    gl.uniform1f(u.radius, r);
    blit(velocity.write); velocity.swap();

    u = use(progs.splat, dye.texel, { target: dye.read });
    gl.uniform2f(u.point, x, y);
    gl.uniform3f(u.color, color[0], color[1], color[2]);
    gl.uniform1f(u.radius, r);
    blit(dye.write); dye.swap();
  }

  function clearAll() {
    for (const d of [velocity, dye, pressure]) {
      for (const t of [d.read, d.write]) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    }
  }

  // ----------------------------------------------------------------- colour
  function hsv(h, s, v) {
    const i = Math.floor(h * 6), f = h * 6 - i;
    const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
    return [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
  }
  const palettes = {
    ink: () => hsv(0.5 + Math.random() * 0.35, 0.75, 1),
    ember: () => hsv(Math.random() * 0.12, 0.85, 1),
    spectrum: () => hsv(Math.random(), 0.9, 1),
  };
  function nextColor() {
    return palettes[config.palette]().map((c) => c * 0.18);
  }

  // ---------------------------------------------------------------- input
  const pointers = new Map();
  let draggingObstacle = null;
  let lastInput = performance.now();
  const hint = document.getElementById("hint");

  function toUv(e) {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height];
  }
  function insideObstacle(x, y) {
    if (!obstacle.on) return false;
    const a = canvas.width / canvas.height;
    const dx = (x - obstacle.x) * a, dy = y - obstacle.y;
    return dx * dx + dy * dy < obstacle.r * obstacle.r * 1.3;
  }

  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    const [x, y] = toUv(e);
    lastInput = performance.now();
    hint.classList.add("gone");
    if (insideObstacle(x, y)) { draggingObstacle = e.pointerId; return; }
    pointers.set(e.pointerId, { x, y, dx: 0, dy: 0, moved: false, color: nextColor() });
  });
  canvas.addEventListener("pointermove", (e) => {
    const [x, y] = toUv(e);
    if (draggingObstacle === e.pointerId) {
      obstacle.x = Math.min(0.98, Math.max(0.02, x));
      obstacle.y = Math.min(0.98, Math.max(0.02, y));
      return;
    }
    const p = pointers.get(e.pointerId);
    if (!p) return;
    const a = canvas.width / canvas.height;
    p.dx = (x - p.x) * (a < 1 ? a : 1);
    p.dy = (y - p.y) * (a > 1 ? 1 / a : 1);
    p.x = x; p.y = y; p.moved = true;
    lastInput = performance.now();
  });
  const release = (e) => {
    if (draggingObstacle === e.pointerId) draggingObstacle = null;
    pointers.delete(e.pointerId);
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);

  function applyInput() {
    for (const p of pointers.values()) {
      if (!p.moved) continue;
      p.moved = false;
      splat(p.x, p.y, p.dx * config.splatForce, p.dy * config.splatForce, p.color);
    }
  }

  function randomSplats(n) {
    for (let i = 0; i < n; i++) {
      const c = nextColor().map((v) => v * 6);
      splat(Math.random(), Math.random(), 1000 * (Math.random() - 0.5), 1000 * (Math.random() - 0.5), c);
    }
  }

  // Idle "stirring" follows a slow Lissajous path so it looks deliberate.
  let autoPhase = Math.random() * 10;
  let autoColor = nextColor();
  function autoStir(dt) {
    autoPhase += dt * 0.55;
    const x = 0.5 + 0.34 * Math.sin(autoPhase * 1.3);
    const y = 0.5 + 0.30 * Math.sin(autoPhase * 0.9 + 1.1);
    const dx = 0.34 * 1.3 * Math.cos(autoPhase * 1.3) * 0.55;
    const dy = 0.30 * 0.9 * Math.cos(autoPhase * 0.9 + 1.1) * 0.55;
    if (Math.random() < dt * 0.6) autoColor = nextColor();
    splat(x, y, dx * 600, dy * 600, autoColor.map((v) => v * 0.6));
  }

  // ---------------------------------------------------------------- UI
  const $ = (id) => document.getElementById(id);
  const bindRange = (id, key, fmt) => {
    const el = $(id), out = $("o-" + id);
    const sync = () => { config[key] = parseFloat(el.value); out.textContent = fmt(config[key]); };
    el.addEventListener("input", sync);
    sync();
  };
  bindRange("curl", "curl", (v) => v.toFixed(0));
  bindRange("vdiss", "velocityDissipation", (v) => v.toFixed(2));
  bindRange("ddiss", "dyeDissipation", (v) => v.toFixed(2));
  bindRange("iters", "pressureIters", (v) => v.toFixed(0));
  bindRange("radius", "radius", (v) => v.toFixed(2));

  const viewButtons = [...document.querySelectorAll("[data-view]")];
  function setView(v) {
    config.view = v;
    viewButtons.forEach((b) => b.setAttribute("aria-checked", String(+b.dataset.view === v)));
  }
  viewButtons.forEach((b) => b.addEventListener("click", () => setView(+b.dataset.view)));

  $("res").addEventListener("change", (e) => { config.simRes = +e.target.value; initTargets(); });
  $("palette").addEventListener("change", (e) => { config.palette = e.target.value; autoColor = nextColor(); });
  $("auto").addEventListener("change", (e) => { config.auto = e.target.checked; });
  const obstacleBox = $("obstacle");
  obstacleBox.addEventListener("change", () => { obstacle.on = obstacleBox.checked; });

  const pauseBtn = $("pause");
  function togglePause() {
    config.paused = !config.paused;
    pauseBtn.textContent = config.paused ? "Resume" : "Pause";
  }
  pauseBtn.addEventListener("click", togglePause);
  $("clear").addEventListener("click", clearAll);

  let snapRequested = false;
  $("snap").addEventListener("click", () => { snapRequested = true; });

  const panel = $("panel"), collapse = $("collapse");
  collapse.addEventListener("click", () => {
    const collapsed = panel.classList.toggle("collapsed");
    collapse.textContent = collapsed ? "+" : "–";
    collapse.setAttribute("aria-expanded", String(!collapsed));
    collapse.title = collapsed ? "Show controls" : "Hide controls";
  });

  window.addEventListener("keydown", (e) => {
    if (e.target.closest && e.target.closest("input, select, button")) return;
    if (e.code === "Space") { e.preventDefault(); togglePause(); }
    else if (e.key === "c" || e.key === "C") clearAll();
    else if (e.key === "o" || e.key === "O") { obstacleBox.checked = !obstacleBox.checked; obstacle.on = obstacleBox.checked; }
    else if (e.key >= "1" && e.key <= "4") setView(+e.key - 1);
  });

  // ---------------------------------------------------------------- loop
  let last = performance.now();
  let fpsFrames = 0, fpsTime = 0;
  const fpsEl = $("fps");

  function frame(now) {
    const dt = Math.min((now - last) / 1000, 1 / 30);
    last = now;
    resize();

    if (!config.paused) {
      applyInput();
      if (config.auto && pointers.size === 0 && now - lastInput > 2500) autoStir(dt);
      step(dt);
    }
    render();

    if (snapRequested) {
      snapRequested = false;
      canvas.toBlob((blob) => {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "fluid-lab.png";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      });
    }

    fpsFrames++; fpsTime += now - (frame.prev || now); frame.prev = now;
    if (fpsTime > 500) {
      fpsEl.textContent = Math.round((fpsFrames * 1000) / fpsTime) + " fps";
      fpsFrames = 0; fpsTime = 0;
    }
    requestAnimationFrame(frame);
  }

  resize();
  randomSplats(9);
  lastInput = performance.now() - 1500;
  requestAnimationFrame(frame);

  // Exposed for automated smoke tests only.
  window.__fluidLab = { config, obstacle, splat, randomSplats };
})();
