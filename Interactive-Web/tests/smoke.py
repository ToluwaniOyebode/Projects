"""Browser smoke test: every page must load without console errors and draw something.

Usage: python tests/smoke.py [base_url]   (default http://localhost:8000)
Requires: pip install playwright && playwright install chromium
"""
import sys
from playwright.sync_api import sync_playwright

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8000").rstrip("/")
PAGES = {
    "index.html": None,
    "fluid-lab/": "canvas#sim",
    "circuit-sandbox/": "canvas#board",
    "terrain-forge/": "canvas#view",
}
GL_ARGS = ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
IGNORE = ("GPU stall", "GL Driver Message")

failures = []
with sync_playwright() as p:
    browser = p.chromium.launch(args=GL_ARGS)
    for path, canvas in PAGES.items():
        for name, vp in (("desktop", {"width": 1280, "height": 800}), ("phone", {"width": 390, "height": 780})):
            page = browser.new_page(viewport=vp)
            problems = []
            page.on("pageerror", lambda e: problems.append(f"pageerror: {e}"))
            page.on("console", lambda m: problems.append(f"{m.type}: {m.text}") if m.type == "error" and not any(i in m.text for i in IGNORE) else None)
            page.goto(f"{BASE}/{path}")
            page.wait_for_timeout(2500)
            overflow = page.evaluate("document.documentElement.scrollWidth > window.innerWidth + 1")
            if overflow:
                problems.append("horizontal scroll at " + name)
            if canvas:
                # A blank canvas has one distinct colour; a live scene has many.
                distinct = page.evaluate("""(sel) => {
                    const c = document.querySelector(sel);
                    const t = document.createElement('canvas'); t.width = 64; t.height = 64;
                    const x = t.getContext('2d'); x.drawImage(c, 0, 0, 64, 64);
                    const d = x.getImageData(0, 0, 64, 64).data; const s = new Set();
                    for (let i = 0; i < d.length; i += 4) s.add((d[i] >> 3) + ',' + (d[i+1] >> 3) + ',' + (d[i+2] >> 3));
                    return s.size;
                }""", canvas)
                if distinct < 8:
                    problems.append(f"canvas looks blank ({distinct} colours)")
            status = "ok" if not problems else "FAIL"
            print(f"{status:4} {path:20} {name:8}", "; ".join(problems))
            if problems:
                failures.append((path, name, problems))
            page.close()
    browser.close()
sys.exit(1 if failures else 0)
