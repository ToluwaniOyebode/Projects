/*
 * Terrain Forge core: seeded fractal noise and particle-based hydraulic erosion.
 * Pure functions on Float32Array heightmaps, so it runs in Node for tests.
 *
 * Erosion follows the droplet model popularised by Sebastian Lague and Hans
 * Theobald Beyer: each droplet rolls downhill, carries sediment in proportion to
 * its speed, volume and slope, deposits when over capacity, and evaporates.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Terrain = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Small, fast, seedable PRNG.
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // 2D gradient noise with a seeded permutation table.
  function makeNoise(seed) {
    const rand = mulberry32(seed);
    const perm = new Uint8Array(512);
    const p = Array.from({ length: 256 }, (_, i) => i);
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [p[i], p[j]] = [p[j], p[i]];
    }
    for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
    const grads = [[1, 1], [-1, 1], [1, -1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1]];
    const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
    return function noise(x, y) {
      const xi = Math.floor(x), yi = Math.floor(y);
      const xf = x - xi, yf = y - yi;
      const X = xi & 255, Y = yi & 255;
      const g = (h, dx, dy) => { const v = grads[h & 7]; return v[0] * dx + v[1] * dy; };
      const aa = perm[perm[X] + Y], ab = perm[perm[X] + Y + 1];
      const ba = perm[perm[X + 1] + Y], bb = perm[perm[X + 1] + Y + 1];
      const u = fade(xf), v = fade(yf);
      const x1 = g(aa, xf, yf) + u * (g(ba, xf - 1, yf) - g(aa, xf, yf));
      const x2 = g(ab, xf, yf - 1) + u * (g(bb, xf - 1, yf - 1) - g(ab, xf, yf - 1));
      return (x1 + v * (x2 - x1)) * 1.41; // roughly [-1, 1]
    };
  }

  /**
   * Generate a size×size heightmap in [0, 1].
   * opts: seed, scale (features across the map), octaves, persistence, lacunarity,
   *       ridged (0..1 blend of ridged multifractal), island (0..1 edge falloff)
   */
  function generate(size, opts) {
    const o = Object.assign({ seed: 1, scale: 3, octaves: 6, persistence: 0.5, lacunarity: 2, ridged: 0.4, island: 0.0 }, opts);
    const noise = makeNoise(o.seed);
    const h = new Float32Array(size * size);
    let min = Infinity, max = -Infinity;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const nx = x / size, ny = y / size;
        let amp = 1, freq = o.scale, sum = 0, norm = 0;
        for (let k = 0; k < o.octaves; k++) {
          const n = noise(nx * freq + k * 17.3, ny * freq + k * 9.1);
          const ridge = 1 - Math.abs(n);
          const v = (1 - o.ridged) * (n * 0.5 + 0.5) + o.ridged * ridge * ridge;
          sum += v * amp;
          norm += amp;
          amp *= o.persistence;
          freq *= o.lacunarity;
        }
        let v = sum / norm;
        if (o.island > 0) {
          const dx = nx * 2 - 1, dy = ny * 2 - 1;
          const d = Math.min(1, Math.sqrt(dx * dx + dy * dy));
          v = v * (1 - o.island * Math.pow(d, 2.2)) - o.island * 0.15 * Math.pow(d, 4);
        }
        h[y * size + x] = v;
      }
    }
    for (let i = 0; i < h.length; i++) { if (h[i] < min) min = h[i]; if (h[i] > max) max = h[i]; }
    const span = max - min || 1;
    for (let i = 0; i < h.length; i++) h[i] = (h[i] - min) / span;
    return h;
  }

  // Bilinear height and gradient at a fractional position.
  function sample(h, size, x, y) {
    const xi = Math.floor(x), yi = Math.floor(y);
    const u = x - xi, v = y - yi;
    const i = yi * size + xi;
    const h00 = h[i], h10 = h[i + 1], h01 = h[i + size], h11 = h[i + size + 1];
    return {
      height: h00 * (1 - u) * (1 - v) + h10 * u * (1 - v) + h01 * (1 - u) * v + h11 * u * v,
      gx: (h10 - h00) * (1 - v) + (h11 - h01) * v,
      gy: (h01 - h00) * (1 - u) + (h11 - h10) * u,
    };
  }

  const DEFAULT_EROSION = {
    inertia: 0.05, capacity: 4, minCapacity: 0.01, deposit: 0.3, erode: 0.3,
    evaporate: 0.01, gravity: 4, maxLifetime: 40, radius: 3, startWater: 1, startSpeed: 1,
  };

  function brushWeights(radius) {
    const offsets = [];
    let total = 0;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d <= radius) { const w = 1 - d / radius; offsets.push([dx, dy, w]); total += w; }
      }
    }
    return offsets.map(([dx, dy, w]) => [dx, dy, w / total]);
  }

  /**
   * Erode the heightmap in place with `droplets` droplets.
   * Returns { eroded, deposited, lost } totals (lost = sediment carried off the map edge) so callers (and tests) can check mass flow.
   */
  function erode(h, size, droplets, seed, params) {
    const P = Object.assign({}, DEFAULT_EROSION, params);
    const rand = mulberry32(seed);
    const brush = brushWeights(P.radius);
    let eroded = 0, deposited = 0, lost = 0;

    for (let d = 0; d < droplets; d++) {
      let px = rand() * (size - 3) + 1, py = rand() * (size - 3) + 1;
      let dx = 0, dy = 0, speed = P.startSpeed, water = P.startWater, sediment = 0, escaped = false;

      for (let life = 0; life < P.maxLifetime; life++) {
        const ix = Math.floor(px), iy = Math.floor(py);
        const s = sample(h, size, px, py);

        dx = dx * P.inertia - s.gx * (1 - P.inertia);
        dy = dy * P.inertia - s.gy * (1 - P.inertia);
        const len = Math.hypot(dx, dy);
        if (len < 1e-9) { const a = rand() * Math.PI * 2; dx = Math.cos(a); dy = Math.sin(a); }
        else { dx /= len; dy /= len; }

        px += dx; py += dy;
        if (px < 1 || px >= size - 2 || py < 1 || py >= size - 2) { escaped = true; break; }

        const drop = sample(h, size, px, py).height - s.height; // negative when moving downhill
        const cap = Math.max(-drop * speed * water * P.capacity, P.minCapacity);

        if (sediment > cap || drop > 0) {
          // Deposit: fill the pit we climbed into, or shed the excess carried sediment.
          const amount = drop > 0 ? Math.min(drop, sediment) : (sediment - cap) * P.deposit;
          sediment -= amount;
          deposited += amount;
          const u = px - Math.floor(px), v = py - Math.floor(py);
          // Deposit at the position we left (ix, iy), bilinearly.
          const fx = s.height; void fx;
          const ou = (px - dx) - ix, ov = (py - dy) - iy;
          const i = iy * size + ix;
          h[i] += amount * (1 - ou) * (1 - ov);
          h[i + 1] += amount * ou * (1 - ov);
          h[i + size] += amount * (1 - ou) * ov;
          h[i + size + 1] += amount * ou * ov;
          void u; void v;
        } else {
          // Erode: take material from a brush around the previous cell, never digging below the destination.
          const amount = Math.min((cap - sediment) * P.erode, -drop);
          for (const [bx, by, w] of brush) {
            const cx = ix + bx, cy = iy + by;
            if (cx < 0 || cy < 0 || cx >= size || cy >= size) continue;
            const idx = cy * size + cx;
            const take = Math.min(h[idx], amount * w);
            h[idx] -= take;
            sediment += take;
            eroded += take;
          }
        }

        speed = Math.sqrt(Math.max(0, speed * speed - drop * P.gravity));
        water *= 1 - P.evaporate;
      }
      if (escaped) lost += sediment; // the map edge is a drain
      else if (sediment > 0) {
        // A droplet that dies inside the map settles its load over a soft brush.
        const ix = Math.floor(px), iy = Math.floor(py);
        for (const [bx, by, w] of brush) {
          const cx = ix + bx, cy = iy + by;
          if (cx < 0 || cy < 0 || cx >= size || cy >= size) continue;
          h[cy * size + cx] += sediment * w;
        }
        deposited += sediment;
      }
    }
    return { eroded, deposited, lost };
  }

  /** Smooth thermal relaxation: slopes steeper than `talus` shed material to lower neighbours. */
  function thermal(h, size, iterations, talus, rate) {
    const nb = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    for (let it = 0; it < iterations; it++) {
      for (let y = 1; y < size - 1; y++) {
        for (let x = 1; x < size - 1; x++) {
          const i = y * size + x;
          let maxDiff = 0, total = 0;
          for (const [dx, dy] of nb) { const d = h[i] - h[i + dy * size + dx]; if (d > talus) { total += d; if (d > maxDiff) maxDiff = d; } }
          if (total <= 0) continue;
          const move = rate * (maxDiff - talus);
          for (const [dx, dy] of nb) {
            const j = i + dy * size + dx, d = h[i] - h[j];
            if (d > talus) { const m = (move * d) / total; h[i] -= m; h[j] += m; }
          }
        }
      }
    }
  }

  /** Smooth per-vertex normals from central differences. `heightScale` is relief height in map-width units. */
  function normals(h, size, heightScale) {
    const out = new Float32Array(size * size * 3);
    const cell = 1 / (size - 1);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const l = h[y * size + Math.max(0, x - 1)], r = h[y * size + Math.min(size - 1, x + 1)];
        const t = h[Math.max(0, y - 1) * size + x], b = h[Math.min(size - 1, y + 1) * size + x];
        const nx = (l - r) * heightScale, ny = 2 * cell, nz = (t - b) * heightScale;
        const len = Math.hypot(nx, ny, nz) || 1;
        const o = (y * size + x) * 3;
        out[o] = nx / len; out[o + 1] = ny / len; out[o + 2] = nz / len;
      }
    }
    return out;
  }

  function totalMass(h) { let s = 0; for (let i = 0; i < h.length; i++) s += h[i]; return s; }

  return { mulberry32, makeNoise, generate, erode, thermal, normals, sample, totalMass, DEFAULT_EROSION };
});
