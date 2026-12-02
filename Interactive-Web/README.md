# Interactive Web

Three simulations that run entirely in the browser. There is no framework, no bundler and no build step: each project is plain HTML, CSS and JavaScript, and the physics is written from scratch.

| Project | What it does | Technique |
| --- | --- | --- |
| [Fluid Lab](fluid-lab/) | Stir a live fluid with your mouse or finger | Stable-fluids Navier–Stokes solver in WebGL2 fragment shaders |
| [Circuit Sandbox](circuit-sandbox/) | Draw a circuit and watch it run with a live oscilloscope | Modified nodal analysis, trapezoidal integration, Newton–Raphson |
| [Terrain Forge](terrain-forge/) | Generate a mountain range and erode it with simulated rain | Fractal noise, droplet hydraulic erosion, raw WebGL2 mesh |

![Fluid Lab](assets/fluid-lab.png)
![Circuit Sandbox](assets/circuit-sandbox.png)
![Terrain Forge](assets/terrain-forge.png)

## Run it

```bash
cd Interactive-Web
python3 -m http.server 8000     # then open http://localhost:8000
npm test                        # solver and terrain unit tests (Node 20+, no dependencies)
```

The pages load their own scripts with relative paths, so any static file server works. The `Interactive Web` GitHub Actions workflow runs the unit tests and a browser smoke test (every page loads, draws, and does not scroll sideways on a phone).

## How each one works

### Fluid Lab

Each frame runs the classic pipeline from Jos Stam's *Stable Fluids* as full-screen shader passes over half-float textures: curl, vorticity confinement, divergence, a Jacobi pressure solve, a pressure-gradient subtraction, then semi-Lagrangian advection of velocity and dye. Velocity lives on a coarse grid (64 to 256 cells) and dye on a finer texture so the picture stays sharp. The optional circular obstacle is enforced inside every pass as a no-penetration boundary.

Things to try: switch to the **Pressure** view and drag; raise **Pressure solver passes** to see the flow get less compressible; drop the obstacle and watch a vortex street form behind it.

### Circuit Sandbox

`solver.js` has no DOM code and runs in both the browser and Node. It merges wires into electrical nodes with union-find, stamps every part into an MNA matrix, and solves it with partial-pivot Gaussian elimination.

- **Capacitors and inductors** use trapezoidal-rule companion models, which conserve energy: an LC tank keeps its amplitude instead of decaying numerically.
- **Diodes and LEDs** use the Shockley equation with Newton–Raphson iteration and SPICE-style junction voltage limiting so the exponential does not diverge.
- **Wire currents** are recovered from Kirchhoff's current law over a spanning tree, so the animated current dots are physical.
- A tiny leak conductance (1 nS) to ground keeps floating nodes solvable, so a half-built circuit never crashes the solver.

`solver.test.js` checks the solver against closed-form answers: the divider ratio, the RC charge curve at one time constant, the LC resonant frequency and energy conservation, the RL current rise, diode and LED forward drops, switches, AC sources and floating parts.

### Terrain Forge

`terrain.js` is pure and deterministic for a given seed. Heights come from several octaves of gradient noise blended with ridged multifractal noise, with an optional island falloff. Erosion follows the droplet model: each drop rolls downhill, picks up sediment in proportion to its speed, volume and slope, deposits it when over capacity, and evaporates. The map edge acts as a drain.

The tests check that generation is deterministic, that erosion conserves mass (the soil taken equals the soil deposited plus the soil carried off the edge), that it wears down the highest ground without producing spikes, and that normals are unit length.

## Known limits

- Fluid Lab needs WebGL2 with float render targets. Very old phones show a message instead of the simulation.
- Circuit Sandbox solves a dense matrix every step, so it suits circuits up to a few dozen parts. It is a teaching simulator, not SPICE: there are no transistors or op-amps.
- Terrain Forge erodes on the CPU in batches of 6,000 drops per frame, so a million drops takes a while on a slow device. Pause and resume at any time.
