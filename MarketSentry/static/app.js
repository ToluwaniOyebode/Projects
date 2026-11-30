"use strict";

const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = new Intl.NumberFormat("en-US");
const money = (v) => "$" + new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v);
const pct = (v) => (v == null ? "–" : Math.round(v * 100) + "%");
const hhmm = (sec) => { const t = 34200 + sec; return `${String(Math.floor(t / 3600)).padStart(2, "0")}:${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}`; };
const band = (r) => (r >= 60 ? "hi" : r >= 35 ? "mid" : "lo");
const STATUS = { new: "New", in_review: "In review", escalated: "Escalated", dismissed: "Dismissed", reported: "Reported" };
const ACTION = { in_review: ["Start review", "alt"], escalated: ["Escalate", "warn"], dismissed: ["Dismiss as legitimate", "alt"], reported: ["File regulatory report", "warn"] };

const state = { selected: null, view: "queue" };

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (err ? " err" : "");
  clearTimeout(toast.h);
  toast.h = setTimeout(() => (t.className = ""), 3200);
}

const analyst = () => $("#analyst").value.trim() || "analyst";

// ------------------------------------------------------------------ KPIs
async function loadSummary() {
  const s = await api("/api/summary");
  const tiles = [
    [s.open, "Open alerts"],
    [s.open_high_risk, "Open · high AI risk"],
    [s.status.escalated || 0, "Escalated"],
    [s.status.dismissed || 0, "Dismissed"],
    [fmt.format(s.data.orders), "Orders monitored"],
    [money(s.data.notional), `Notional · ${s.data.days} days`],
  ];
  $("#kpis").innerHTML = tiles.map(([v, l]) => `<div class="kpi"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join("");
}

// ---------------------------------------------------------------- queue
async function loadAlerts() {
  const p = new URLSearchParams({ status: $("#f-status").value, detector: $("#f-detector").value, sort: $("#f-sort").value, q: $("#f-q").value.trim() });
  for (const [k, v] of [...p]) if (!v) p.delete(k);
  const rows = await api("/api/alerts?" + p);
  const ul = $("#alerts");
  if (!rows.length) { ul.innerHTML = `<li class="empty" style="margin:40px 0">No alerts match.</li>`; return; }
  ul.innerHTML = rows.map((a) => `
    <li><button data-id="${a.id}" aria-current="${a.id === state.selected}">
      <span class="risk ${band(a.risk)}" title="AI risk">${Math.round(a.risk)}</span>
      <span><span class="t">${esc(a.detector_label)} · ${esc(a.symbol)}</span><br>
        <span class="s">${esc(a.account_id)} · ${esc(a.day)} · rule ${Math.round(a.rule_score)}</span></span>
      <span class="pill ${a.status}">${STATUS[a.status]}</span>
    </button></li>`).join("");
  if (state.selected == null) select(rows[0].id);
}

$("#alerts").addEventListener("click", (e) => { const b = e.target.closest("button[data-id]"); if (b) select(+b.dataset.id); });
for (const id of ["#f-status", "#f-detector", "#f-sort"]) $(id).addEventListener("change", loadAlerts);
$("#f-q").addEventListener("input", () => { clearTimeout(loadAlerts.h); loadAlerts.h = setTimeout(loadAlerts, 250); });
$("#run").addEventListener("click", async () => {
  try { const r = await api("/api/surveillance/run", { method: "POST", body: { analyst: analyst() } });
    toast(`Surveillance complete: ${r.detected} patterns, ${r.total_alerts} alerts on file`); refresh(); }
  catch (e) { toast(e.message, true); }
});

// --------------------------------------------------------------- detail
async function select(id) {
  state.selected = id;
  document.querySelectorAll("#alerts button").forEach((b) => b.setAttribute("aria-current", +b.dataset.id === id));
  try { renderDetail(await api(`/api/alerts/${id}`)); } catch (e) { toast(e.message, true); }
}

function chart(a) {
  const W = 640, H = 220, P = { l: 52, r: 12, t: 12, b: 26 };
  const [t0, t1] = a.evidence.window;
  const pts = a.bars.map((b) => ({ t: b.minute * 60 + 30, p: b.close }));
  const ev = [...a.evidence.orders.map((o) => ({ t: o.t, p: o.limit_price, side: o.side, kind: o.status })),
              ...a.evidence.trades.map((t) => ({ t: t.t, p: t.price, side: t.buy_account === a.account_id ? "buy" : "sell", kind: "filled" }))];
  const ps = [...pts.map((d) => d.p), ...ev.map((d) => d.p)];
  if (!ps.length) return "";
  let lo = Math.min(...ps), hi = Math.max(...ps);
  const pad = (hi - lo || hi * 0.01) * 0.12; lo -= pad; hi += pad;
  const x = (t) => P.l + ((t - t0) / Math.max(1, t1 - t0)) * (W - P.l - P.r);
  const y = (p) => P.t + (1 - (p - lo) / (hi - lo)) * (H - P.t - P.b);
  const line = pts.map((d, i) => `${i ? "L" : "M"}${x(d.t).toFixed(1)},${y(d.p).toFixed(1)}`).join("");
  const ticks = [0, 0.5, 1].map((f) => lo + (hi - lo) * f);
  const xt = [0, 0.25, 0.5, 0.75, 1].map((f) => t0 + (t1 - t0) * f);
  const news = a.news.filter((n) => n.minute * 60 >= t0 && n.minute * 60 <= t1).map((n) =>
    `<line x1="${x(n.minute * 60)}" x2="${x(n.minute * 60)}" y1="${P.t}" y2="${H - P.b}" stroke="var(--mid)" stroke-dasharray="4 3"/>
     <text x="${x(n.minute * 60) + 4}" y="${P.t + 10}" font-size="10" fill="var(--mid)">news ${n.impact > 0 ? "+" : ""}${(n.impact * 100).toFixed(1)}%</text>`).join("");
  const marks = ev.map((d) => {
    const c = d.side === "buy" ? "var(--good)" : "var(--bad)";
    return d.kind === "cancelled"
      ? `<rect x="${x(d.t) - 4}" y="${y(d.p) - 4}" width="8" height="8" fill="none" stroke="${c}" stroke-width="1.6"><title>Cancelled ${d.side} @ ${d.p}</title></rect>`
      : `<circle cx="${x(d.t)}" cy="${y(d.p)}" r="3.6" fill="${c}"><title>Filled ${d.side} @ ${d.p} · ${hhmm(d.t)}</title></circle>`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Price of ${esc(a.symbol)} with flagged orders">
    ${ticks.map((p) => `<line x1="${P.l}" x2="${W - P.r}" y1="${y(p)}" y2="${y(p)}" stroke="var(--line)"/>
      <text x="${P.l - 6}" y="${y(p) + 4}" font-size="10" text-anchor="end" fill="var(--muted)">${p.toFixed(2)}</text>`).join("")}
    ${xt.map((t) => `<text x="${x(t)}" y="${H - 8}" font-size="10" text-anchor="middle" fill="var(--muted)">${hhmm(t)}</text>`).join("")}
    ${news}<path d="${line}" fill="none" stroke="var(--chart)" stroke-width="1.8"/>${marks}</svg>
    <div class="legend"><span><i style="background:var(--chart)"></i>${esc(a.symbol)} price</span>
      <span><i style="background:var(--good)"></i>Buy</span><span><i style="background:var(--bad)"></i>Sell</span>
      <span>● filled &nbsp;□ cancelled</span></div>`;
}

function featureValue(v) {
  if (Array.isArray(v)) return v.join(", ");
  if (typeof v === "number" && Math.abs(v) < 1 && v !== 0 && !Number.isInteger(v)) return (v * 100).toFixed(1) + "%";
  if (typeof v === "number") return fmt.format(v);
  return v;
}

function renderDetail(a) {
  const maxC = Math.max(0.5, ...a.explanation.map((c) => Math.abs(c.contribution)));
  const contrib = a.explanation.slice(0, 7).map((c) => {
    const w = (Math.abs(c.contribution) / maxC) * 50;
    return `<span>${esc(c.label)}</span><span class="bar"><i class="${c.contribution >= 0 ? "pos" : "neg"}" style="width:${w}%"></i></span>
      <span class="num">${c.contribution >= 0 ? "+" : ""}${c.contribution.toFixed(2)}</span>`;
  }).join("");
  const rows = [...a.evidence.orders.map((o) => ({ t: o.t, id: o.id, side: o.side, qty: o.qty, px: o.limit_price, st: o.status, life: o.closed_t - o.t })),
                ...a.evidence.trades.map((t) => ({ t: t.t, id: t.id, side: `${t.buy_account} ← ${t.sell_account}`, qty: t.qty, px: t.price, st: "trade", life: null }))]
    .sort((p, q) => p.t - q.t);
  const actions = a.allowed_transitions.map((s) => `<button class="btn ${ACTION[s][1] === "warn" ? "warn" : ACTION[s][1] === "alt" ? "alt" : ""}" data-to="${s}">${ACTION[s][0]}</button>`).join("");
  $("#detail").innerHTML = `
    <div class="d-head">
      <div><h2>${esc(a.detector_label)} · ${esc(a.symbol)}</h2>
        <div class="meta">${esc(a.account.name)} (${esc(a.account_id)} · ${esc(a.account.role.replace("_", " "))})${a.related_account_id ? " ↔ " + esc(a.related_account_id) : ""} · ${esc(a.day)}</div>
        <div style="margin-top:6px"><span class="pill ${a.status}">${STATUS[a.status]}</span> ${a.assignee ? `<span class="meta">· ${esc(a.assignee)}</span>` : ""}</div></div>
      <div class="scores">
        <div class="score"><b class="risk ${band(a.risk)}" style="height:auto;padding:0 6px">${Math.round(a.risk)}</b><span>AI risk</span></div>
        <div class="score"><b>${Math.round(a.rule_score)}</b><span>Rule score</span></div></div>
    </div>
    <p class="summary">${esc(a.summary)}</p>
    <div class="chart">${chart(a)}</div>
    <div class="grid2">
      <div><h3>Why the model ranks it here</h3>
        ${contrib ? `<div class="contrib">${contrib}</div><p class="note">Contribution to log-odds. Orange raises risk, teal lowers it.</p>` : `<p class="note">Model not trained yet.</p>`}</div>
      <div><h3>Detector measurements</h3><dl class="facts">${Object.entries(a.features).map(([k, v]) => `<dt>${esc(k.replaceAll("_", " "))}</dt><dd>${esc(featureValue(v))}</dd>`).join("")}</dl></div>
    </div>
    <h3>Evidence (${rows.length})</h3>
    <div class="scroll"><table><thead><tr><th>Time</th><th>ID</th><th>Side</th><th class="n">Qty</th><th class="n">Price</th><th>Status</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${hhmm(r.t)}</td><td>${esc(r.id)}</td><td class="${r.side === "buy" || r.side === "sell" ? r.side : ""}">${esc(r.side)}</td>
        <td class="n">${fmt.format(r.qty)}</td><td class="n">${r.px.toFixed(2)}</td><td>${esc(r.st)}${r.st === "cancelled" ? ` after ${r.life}s` : ""}</td></tr>`).join("")}
    </tbody></table></div>
    <div class="grid2">
      <div><h3>Decision</h3><div class="actions">
        ${actions ? `<textarea id="note" placeholder="Rationale (required to escalate, dismiss or report)" maxlength="2000"></textarea>
        <div class="btns">${actions}<button class="btn alt" data-note>Add note</button></div>` : `<p class="note">Case closed: a regulatory report has been filed.</p>`}
      </div></div>
      <div><h3>Case history</h3><ul class="timeline">
        ${a.notes.map((n) => `<li>${esc(n.body)}<small>${esc(n.author)} · ${esc(n.created_at.replace("T", " ").slice(0, 16))}</small></li>`).join("") || `<li class="note">No notes yet.</li>`}
        ${a.history.filter((h) => h.action === "alert.transition").map((h) => `<li>${STATUS[h.payload.from]} → ${STATUS[h.payload.to]}<small>${esc(h.actor)} · audit #${h.seq}</small></li>`).join("")}
      </ul></div>
    </div>`;
}

$("#detail").addEventListener("click", async (e) => {
  const b = e.target.closest("button"); if (!b) return;
  const note = $("#note")?.value || "";
  try {
    if (b.dataset.to) {
      renderDetail(await api(`/api/alerts/${state.selected}/transition`, { method: "POST", body: { to: b.dataset.to, analyst: analyst(), note } }));
      toast(`Alert moved to ${STATUS[b.dataset.to]}`);
    } else if ("note" in b.dataset) {
      renderDetail(await api(`/api/alerts/${state.selected}/notes`, { method: "POST", body: { analyst: analyst(), body: note } }));
      toast("Note added");
    } else return;
    loadAlerts(); loadSummary();
  } catch (err) { toast(err.message, true); }
});

// ---------------------------------------------------------------- model
async function loadModel() {
  const m = await api("/api/model");
  const v = $("#view-model");
  if (!m.trained) { v.innerHTML = `<div class="panel audit-panel"><p>No model yet.</p><button class="btn" id="train">Train from dispositions</button></div>`; return; }
  const b = m.metrics.baseline, md = m.metrics.model;
  const row = (label, val, color) => `<span>${label}</span><span class="track"><i style="width:${(val ?? 0) * 100}%;background:${color}"></i></span><span class="num">${pct(val)}</span>`;
  const maxW = Math.max(...m.weights.map((w) => Math.abs(w.weight)));
  v.innerHTML = `<div class="model-grid">
    <div class="panel">
      <h3 style="margin-top:0">Held-out performance · ${m.metrics.holdout_alerts} unworked alerts</h3>
      <p class="note">Precision@k: of the top k alerts in the queue (k = ${md.k}, the number of genuine issues), how many are real. This is what decides analyst workload.</p>
      <div class="cmp">${row("Rules only", b.precision_at_k, "var(--lo)")}</div>
      <div class="cmp">${row("Rules + model", md.precision_at_k, "var(--accent)")}</div>
      <h3>Ranking quality (AUC)</h3>
      <div class="cmp">${row("Rules only", b.auc, "var(--lo)")}</div>
      <div class="cmp">${row("Rules + model", md.auc, "var(--accent)")}</div>
      <p class="note">Trained on ${m.n_train} worked alerts (${m.metrics.training_positives} escalated, ${m.metrics.training_negatives} dismissed) at ${esc(m.trained_at.replace("T", " ").slice(0, 16))} UTC.
      Ground truth for scoring comes from the synthetic generator. On real data it comes only from analyst decisions, so expect lower numbers.</p>
      <button class="btn" id="train">Retrain on current decisions</button>
    </div>
    <div class="panel">
      <h3 style="margin-top:0">Learned weights</h3>
      <p class="note">Logistic regression, so every weight is inspectable. Positive weights push alerts up the queue.</p>
      <div class="contrib">${m.weights.filter((w) => w.feature !== "bias").sort((p, q) => Math.abs(q.weight) - Math.abs(p.weight)).map((w) =>
        `<span>${esc(w.label)}</span><span class="bar"><i class="${w.weight >= 0 ? "pos" : "neg"}" style="width:${(Math.abs(w.weight) / maxW) * 50}%"></i></span><span class="num">${w.weight.toFixed(2)}</span>`).join("")}</div>
    </div></div>`;
}

$("#view-model").addEventListener("click", async (e) => {
  if (e.target.id !== "train") return;
  try { await api("/api/model/train", { method: "POST", body: { analyst: analyst() } }); toast("Model retrained and queue re-scored"); refresh(); }
  catch (err) { toast(err.message, true); }
});

// ---------------------------------------------------------------- audit
async function loadAudit() {
  const [log, ver] = await Promise.all([api("/api/audit?limit=100"), api("/api/audit/verify")]);
  $("#view-audit").innerHTML = `<div class="panel audit-panel">
    <div class="d-head"><div><h2>Tamper-evident audit trail</h2>
      <p class="note">Each entry stores the SHA-256 of the previous entry. Editing or deleting any row breaks every hash after it.</p></div>
      <span class="verify ${ver.valid ? "ok" : "bad"}">${ver.valid ? "✓ Chain intact" : "✗ Broken at #" + ver.broken_at} · ${ver.entries} entries</span></div>
    <div class="scroll" style="max-height:none"><table><thead><tr><th>#</th><th>When (UTC)</th><th>Actor</th><th>Action</th><th>Entity</th><th>Details</th><th>Hash</th></tr></thead><tbody>
    ${log.map((r) => `<tr><td>${r.seq}</td><td>${esc(r.at.replace("T", " ").slice(0, 19))}</td><td>${esc(r.actor)}</td><td>${esc(r.action)}</td><td>${esc(r.entity)}</td>
      <td>${esc(Object.entries(r.payload).filter(([k]) => k !== "weights").map(([k, v]) => `${k}: ${Array.isArray(v) ? v.length + " items" : v}`).join(" · "))}</td>
      <td class="hash">${esc(r.hash.slice(0, 12))}…</td></tr>`).join("")}
    </tbody></table></div></div>`;
}

// ---------------------------------------------------------------- views
document.querySelectorAll("nav button").forEach((b) => b.addEventListener("click", () => {
  state.view = b.dataset.view;
  document.querySelectorAll("nav button").forEach((x) => x.setAttribute("aria-selected", x === b));
  document.querySelectorAll(".view").forEach((v) => (v.hidden = v.id !== "view-" + state.view));
  refresh();
}));

function refresh() {
  loadSummary().catch((e) => toast(e.message, true));
  ({ queue: async () => { await loadAlerts(); if (state.selected != null) select(state.selected); }, model: loadModel, audit: loadAudit })[state.view]()
    .catch((e) => toast(e.message, true));
}

refresh();
