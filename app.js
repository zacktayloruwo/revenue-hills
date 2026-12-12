// Revenue hills explorer. Data are queried in the browser with DuckDB-WASM;
// charts are drawn with D3. No build step: static files only.
import * as duckdb from "https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.29.0/+esm";
import * as d3 from "https://cdn.jsdelivr.net/npm/d3@7/+esm";

const PROV = { AB: "Alberta", BC: "British Columbia", ON: "Ontario", QC: "Quebec" };
const CLASS_ORDER = ["residential", "business", "energy", "total"];
const CLASS_LAB = { residential: "Residential", business: "Business", energy: "Oil, gas and utilities", total: "All classes" };
// Quebec's "total" series is the province's global tax rate, which counts business property at the basic rate.
const clab = (c) => (state.province === "QC" && c === "total" ? "All property, at the basic rate" : CLASS_LAB[c]);
const EST_LAB = { same_year: "Same-year estimate", lagged_rate: "Lagged estimate" };
const QUINT = ["var(--q1)", "var(--q2)", "var(--q3)", "var(--q4)", "var(--q5)"];
const CAT = ["var(--series-1)", "var(--series-2)", "var(--series-3)"];
const LINE = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)"];
const OTHER = "var(--other)";

const TABS = ["hills", "corr", "rolling", "why"];
const state = { province: "ON", estimate: "same_year", colour: "none", zoom: false, selected: null, tab: "hills", sort: "value" };
const $ = (id) => document.getElementById(id);
let conn, variables = [], varByName = {};

// ---------- data ----------------------------------------------------------------
async function boot() {
  const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
  const workerUrl = URL.createObjectURL(new Blob([`importScripts("${bundle.mainWorker}");`], { type: "text/javascript" }));
  const db = new duckdb.AsyncDuckDB(new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING), new Worker(workerUrl));
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  URL.revokeObjectURL(workerUrl);
  conn = await db.connect();
  const tables = { hills: false, positions: true, muni: true, series: true, rolling: false, variables: false, decomp: false, decomp_groups: false, decomp_muni: true };
  await Promise.all(Object.keys(tables).map(async (t) => {
    const res = await fetch(`data/${t}.csv`);
    if (!res.ok) throw new Error(`Could not load data/${t}.csv`);
    await db.registerFileText(`${t}.csv`, await res.text());
  }));
  for (const [t, hasId] of Object.entries(tables)) {
    const types = hasId ? ", types = {'entity_id': 'VARCHAR'}" : "";
    await conn.query(`create table ${t} as select * from read_csv('${t}.csv', header = true${types})`);
  }
}
async function q(sql) {
  const res = await conn.query(sql);
  return res.toArray().map((r) => {
    const o = r.toJSON();
    for (const k in o) if (typeof o[k] === "bigint") o[k] = Number(o[k]);
    return o;
  });
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const sq = (s) => `'${String(s).replace(/'/g, "''")}'`;

// ---------- formatting -------------------------------------------------------------
const fmt = {
  int: d3.format(",.0f"), dec1: d3.format(",.1f"), dec2: d3.format(",.2f"),
  dollar: (v) => "$" + d3.format(",.0f")(v), pct1: (v) => d3.format(",.1f")(v) + "%",
};
const fv = (name, v) => (v == null || Number.isNaN(v) ? "n/a" : (fmt[varByName[name]?.format] || String)(v));
const money = (v) => { const a = Math.abs(v); return a >= 1e9 ? `$${d3.format(",.2f")(v / 1e9)} billion` : a >= 1e6 ? `$${d3.format(",.1f")(v / 1e6)} million` : "$" + d3.format(",.0f")(v); };
const pct = (v, d = 2) => d3.format(`.${d}f`)(v) + "%";
const ordinal = (n) => { const s = ["th", "st", "nd", "rd"], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); };

// ---------- hill geometry ------------------------------------------------------------
// log base = a + s * rate, so revenue = rate * exp(s * rate), peaking at rate = -1/s.
const rel = (rate, h) => (rate * Math.exp(h.semi * rate)) / (h.peak_rate * Math.exp(-1));

// ---------- colour ---------------------------------------------------------------------
async function colourScale() {
  const v = varByName[state.colour];
  if (!v) return { fill: () => "var(--series-1)", key: () => 0, legend: [], label: null };
  const p = sq(state.province);
  if (v.kind === "numeric") {
    const br = await q(`with x as (select ${v.var} as v, ntile(5) over (order by ${v.var}) as n from muni where province = ${p} and ${v.var} is not null)
                        select n, min(v) as lo, max(v) as hi from x group by n order by n`);
    const cuts = br.slice(1).map((b) => b.lo);
    const idx = (x) => (x == null ? -1 : d3.bisectRight(cuts, x));
    return {
      label: v.label, key: (d) => idx(d.cval),
      fill: (d) => (idx(d.cval) < 0 ? OTHER : QUINT[idx(d.cval)]),
      legend: br.map((b, i) => ({ colour: QUINT[i], text: `${fv(v.var, b.lo)} to ${fv(v.var, b.hi)}` })).concat([{ colour: OTHER, text: "No data" }]),
    };
  }
  const counts = await q(`select ${v.var} as c, count(*) as n from muni where province = ${p} and ${v.var} is not null group by 1 order by n desc`);
  if (v.kind === "ordinal") {
    const order = ["Under 5,000", "5,000 to 24,999", "25,000 to 99,999", "100,000 and over"].filter((c) => counts.some((x) => x.c === c));
    const cols = [QUINT[0], QUINT[1], QUINT[3], QUINT[4]];
    const idx = (x) => order.indexOf(x);
    return { label: v.label, key: (d) => idx(d.cval), fill: (d) => (idx(d.cval) < 0 ? OTHER : cols[idx(d.cval)]),
             legend: order.map((c, i) => ({ colour: cols[i], text: c })) };
  }
  const top = counts.slice(0, 3).map((x) => x.c), rest = counts.length > 3;
  const idx = (x) => top.indexOf(x);
  return { label: v.label, key: (d) => (idx(d.cval) < 0 ? 9 : idx(d.cval)), fill: (d) => (idx(d.cval) < 0 ? OTHER : CAT[idx(d.cval)]),
           legend: top.map((c, i) => ({ colour: CAT[i], text: c })).concat(rest ? [{ colour: OTHER, text: "Other types" }] : []) };
}

// ---------- tooltip ------------------------------------------------------------------------
const tip = $("tip");
function showTip(html, ev) {
  tip.innerHTML = html; tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = Math.min(ev.clientX + 14, window.innerWidth - r.width - 8) + "px";
  tip.style.top = Math.max(8, ev.clientY - r.height - 10) + "px";
}
const hideTip = () => { tip.hidden = true; };

// ---------- hills ---------------------------------------------------------------------------
async function renderHills() {
  const p = sq(state.province), v = varByName[state.colour];
  const cv = v ? `m.${v.var}` : "null";
  const [hills, pts, scale] = await Promise.all([
    q(`select * from hills where province = ${p} and estimate = ${sq(state.estimate)}`),
    q(`select p.entity_id, p.class, p.rate, p.year, m.name, ${cv} as cval from positions p join muni m using (province, entity_id) where p.province = ${p} order by hash(p.entity_id)`),
    colourScale(),
  ]);
  $("hills-title").textContent = `Illustrative revenue hills, ${PROV[state.province]}`;
  const lg = [`<span class="key"><span class="ln"></span>Median municipality</span>`, `<span class="key"><span class="ln dash"></span>Peak of the hill</span>`];
  if (scale.label) lg.unshift(`<span><strong>${scale.label}:</strong></span>` + scale.legend.map((k) => `<span class="key"><span class="sw" style="background:${k.colour}"></span>${esc(k.text)}</span>`).join(""));
  $("legend").innerHTML = lg.join("");
  $("hills-note").textContent = state.estimate === "same_year"
    ? "Each dot is a municipality at its latest tax rate. The curve assumes the tax base falls by a fixed percentage for each percentage point of rate, using the same-year estimate. That estimate mostly reflects reassessment, so treat the hill as an illustration. Bars under each hill count municipalities by rate."
    : "Each dot is a municipality at its latest tax rate. The curve uses the response to last year's rate change, which is less affected by reassessment. The peaks it implies are far above any rate charged, so they are projections, not findings. Turn on the zoom to see the municipalities.";
  if (state.province === "ON") $("hills-note").textContent += " Ontario's curves are estimated only from years when assessed values were frozen (2005, 2007, 2008, and 2021 on), because in other years reassessment and phase-ins moved the tax base.";
  const host = d3.select("#hills"); host.selectAll("*").remove();
  const classes = CLASS_ORDER.filter((c) => hills.some((h) => h.class === c));
  if (!classes.length) host.append("div").attr("class", "panel").append("div").attr("class", "empty").text("No estimate for this province.");
  for (const cls of classes) drawHill(host.append("div").attr("class", "panel"), hills.find((h) => h.class === cls), pts.filter((d) => d.class === cls), scale);
}

function drawHill(div, h, pts, scale) {
  div.append("h4").text(clab(h.class));
  const med = d3.median(pts, (d) => d.rate), maxRate = d3.max(pts, (d) => d.rate);
  if (h.peak_rate == null) {
    div.append("div").attr("class", "psub").text(`${pts.length} municipalities · median rate ${pct(med)}`);
    div.append("div").attr("class", "empty").text("No peak: with this estimate the tax base does not fall measurably when the rate rises, so the curve keeps climbing.");
    return;
  }
  const past = pts.filter((d) => d.rate > h.peak_rate).length;
  div.append("div").attr("class", "psub").text(`${pts.length} municipalities · median rate ${pct(med)} · peak ${pct(h.peak_rate)} · ${past} past the peak`);
  const W = 440, H = 344, m = { t: 34, r: 14, b: 34, l: 40 }, histH = 54, gap = 10;
  const plotH = H - m.t - m.b - histH - gap;
  const xMax = state.zoom ? maxRate * 1.08 : Math.max(2.2 * h.peak_rate, maxRate * 1.05);
  const x = d3.scaleLinear([0, xMax], [m.l, W - m.r]);
  const yMax = state.zoom ? Math.min(1.05, d3.max(pts, (d) => rel(d.rate, h)) * 1.12) : 1.05;
  const y = d3.scaleLinear([0, yMax], [m.t + plotH, m.t]);
  const svg = div.append("svg").attr("viewBox", `0 0 ${W} ${H}`).attr("role", "img")
    .attr("aria-label", `${clab(h.class)} revenue hill: ${pts.length} municipalities, median rate ${pct(med)}, peak at ${pct(h.peak_rate)}`);
  const yt = y.ticks(4);
  svg.append("g").attr("class", "grid").selectAll("line").data(yt).join("line").attr("x1", m.l).attr("x2", W - m.r).attr("y1", y).attr("y2", y);
  svg.append("g").selectAll("text").data(yt).join("text").attr("x", m.l - 6).attr("y", y).attr("dy", "0.32em").attr("text-anchor", "end").text(d3.format(".0%"));
  const x0 = m.t + plotH + gap + histH;
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${x0})`).call(d3.axisBottom(x).ticks(6).tickSizeOuter(0).tickFormat((d) => d + "%"));
  svg.append("text").attr("x", W - m.r).attr("y", H - 2).attr("text-anchor", "end").text("Total tax rate (% of assessed value)");
  svg.append("text").attr("x", m.l - 34).attr("y", 9).text("Revenue relative to the peak");

  // histogram of rates, stacked by colour group
  const bins = d3.bin().domain([0, xMax]).thresholds(x.ticks(44)).value((d) => d.rate)(pts);
  const yh = d3.scaleLinear([0, d3.max(bins, (b) => b.length) || 1], [0, histH]);
  const hg = svg.append("g");
  for (const b of bins) {
    if (!b.length) continue;
    const groups = d3.rollups(b, (g) => ({ n: g.length, fill: scale.fill(g[0]) }), (d) => scale.key(d)).sort((a, c) => a[0] - c[0]);
    let acc = 0;
    for (const [, g] of groups) {
      const hgt = yh(g.n);
      hg.append("rect").attr("x", x(b.x0) + 0.5).attr("width", Math.max(1, x(b.x1) - x(b.x0) - 1)).attr("y", x0 - acc - hgt).attr("height", Math.max(0.5, hgt - 0.5)).attr("fill", g.fill);
      acc += hgt;
    }
  }
  // curve, reference lines
  const line = d3.line().x((r) => x(r)).y((r) => y(rel(r, h)));
  svg.append("path").attr("class", "curve").attr("d", line(d3.range(0, xMax * 1.0001, xMax / 160)));
  const vline = (rate, cls, label) => {
    if (rate > xMax) return svg.append("text").attr("x", W - m.r).attr("y", m.t - 8).attr("text-anchor", "end").text(`${label} ${pct(rate)} →`);
    svg.append("line").attr("class", "vl " + cls).attr("x1", x(rate)).attr("x2", x(rate)).attr("y1", m.t - 4).attr("y2", x0);
    // median label sits left of its line, peak label right, so they cannot collide
    const right = cls ? x(rate) < W - 80 : x(rate) < m.l + 80;
    svg.append("text").attr("x", x(rate) + (right ? 4 : -4)).attr("y", m.t - 8).attr("text-anchor", right ? "start" : "end").text(`${label} ${pct(rate)}`);
  };
  vline(med, "", "Median"); vline(h.peak_rate, "peak", "Peak");
  // dots
  const px = (d) => x(d.rate), py = (d) => y(rel(d.rate, h));
  svg.append("g").selectAll("circle").data(pts).join("circle").attr("class", "dot").attr("r", 3).attr("cx", px).attr("cy", py).attr("fill", scale.fill).attr("fill-opacity", 0.8);
  const sel = pts.find((d) => d.entity_id === state.selected);
  if (sel) {
    svg.append("circle").attr("class", "sel-ring").attr("r", 7).attr("cx", px(sel)).attr("cy", py(sel));
    const right = px(sel) < W - 150;
    svg.append("text").attr("class", "strong").attr("x", px(sel) + (right ? 11 : -11)).attr("y", py(sel) + 14).attr("text-anchor", right ? "start" : "end").text(sel.name);
  }
  // hover and click: nearest dot
  const ring = svg.append("circle").attr("class", "hover-ring").attr("r", 6).style("display", "none");
  const del = d3.Delaunay.from(pts, px, py);
  svg.append("rect").attr("x", m.l).attr("y", m.t - 8).attr("width", W - m.l - m.r).attr("height", plotH + 16).attr("fill", "transparent").style("cursor", "pointer")
    .on("pointermove", (ev) => {
      const [mx, my] = d3.pointer(ev), d = pts[del.find(mx, my)];
      if (!d || Math.hypot(px(d) - mx, py(d) - my) > 40) { ring.style("display", "none"); return hideTip(); }
      ring.style("display", null).attr("cx", px(d)).attr("cy", py(d));
      const extra = scale.label ? `<span>${scale.label}: ${typeof d.cval === "number" ? fv(state.colour, d.cval) : esc(d.cval ?? "n/a")}</span><br>` : "";
      showTip(`<b>${esc(d.name)}</b><span>Rate ${pct(d.rate)} (${d.year}) · ${d3.format(".0%")(rel(d.rate, h))} of peak revenue</span><br>${extra}<span>Click to select</span>`, ev);
    })
    .on("pointerleave", () => { ring.style("display", "none"); hideTip(); })
    .on("click", (ev) => { const [mx, my] = d3.pointer(ev), d = pts[del.find(mx, my)]; if (d && Math.hypot(px(d) - mx, py(d) - my) <= 40) select(d.entity_id); });
}

// ---------- small line chart with crosshair ---------------------------------------------------
// series: [{name, colour, values: [{x, y, lo?, hi?}]}]
function lineChart(div, series, o = {}) {
  const W = o.width || 300, H = o.height || 150, m = { t: 12, r: o.right ?? 70, b: 22, l: 36 };
  const all = series.flatMap((s) => s.values);
  if (!all.length) { div.append("div").attr("class", "hint").text("No data."); return; }
  const x = d3.scaleLinear(d3.extent(all, (d) => d.x), [m.l, W - m.r]);
  const yd = o.yDomain || d3.extent(all.flatMap((d) => [d.y, d.lo ?? d.y, d.hi ?? d.y]));
  const y = d3.scaleLinear(yd, [H - m.b, m.t]).nice(4);
  const yf = o.yFormat || d3.format(",.2f");
  const svg = div.append("svg").attr("viewBox", `0 0 ${W} ${H}`).attr("role", "img").attr("aria-label", o.label || "");
  const yt = y.ticks(4);
  svg.append("g").attr("class", "grid").selectAll("line").data(yt).join("line").attr("x1", m.l).attr("x2", W - m.r).attr("y1", y).attr("y2", y);
  svg.append("g").selectAll("text").data(yt).join("text").attr("x", m.l - 5).attr("y", y).attr("dy", "0.32em").attr("text-anchor", "end").text(yf);
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`).call(d3.axisBottom(x).ticks(W < 360 ? 4 : 6).tickSizeOuter(0).tickFormat(d3.format("d")));
  for (const r of o.refs || []) {
    svg.append("line").attr("class", "vl" + (r.dash ? " peak" : "")).attr("x1", m.l).attr("x2", W - m.r).attr("y1", y(r.y)).attr("y2", y(r.y)).attr("stroke-opacity", 0.55);
    if (r.label) svg.append("text").attr("x", m.l + 4).attr("y", y(r.y) - 4).text(r.label);
  }
  const ln = d3.line().x((d) => x(d.x)).y((d) => y(d.y)), ar = d3.area().x((d) => x(d.x)).y0((d) => y(d.lo)).y1((d) => y(d.hi));
  const ends = [];
  for (const s of series) {
    if (s.values[0]?.lo != null) svg.append("path").attr("class", "band").attr("fill", s.colour).attr("d", ar(s.values));
    svg.append("path").attr("class", "line").attr("stroke", s.colour).attr("d", ln(s.values));
    const last = s.values[s.values.length - 1];
    svg.append("circle").attr("r", 4).attr("cx", x(last.x)).attr("cy", y(last.y)).attr("fill", s.colour).attr("stroke", "var(--surface-1)").attr("stroke-width", 2);
    ends.push({ s, y: y(last.y) });
  }
  if (o.endLabels !== false) {   // direct labels, nudged apart
    ends.sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 12) ends[i].y = ends[i - 1].y + 12;
    for (const e of ends) svg.append("text").attr("x", W - m.r + 8).attr("y", e.y).attr("dy", "0.32em").text(e.s.name);
  }
  const cross = svg.append("line").attr("class", "cross").attr("y1", m.t).attr("y2", H - m.b).style("display", "none");
  const xs = [...new Set(all.map((d) => d.x))].sort((a, b) => a - b);
  svg.append("rect").attr("x", m.l).attr("y", m.t).attr("width", W - m.l - m.r).attr("height", H - m.t - m.b).attr("fill", "transparent")
    .on("pointermove", (ev) => {
      const xv = xs[d3.bisectCenter(xs, x.invert(d3.pointer(ev)[0]))];
      cross.style("display", null).attr("x1", x(xv)).attr("x2", x(xv));
      const rows = series.map((s) => [s, s.values.find((d) => d.x === xv)]).filter(([, d]) => d)
        .map(([s, d]) => `<span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${s.colour}"></i> ${s.name}: </span>${d.tip ?? yf(d.y)}`);
      showTip(`<b>${o.xLabel ? o.xLabel(xv) : xv}</b>${rows.join("<br>")}`, ev);
    })
    .on("pointerleave", () => { cross.style("display", "none"); hideTip(); });
}

// ---------- rolling estimates --------------------------------------------------------------------
async function renderRolling() {
  const rows = await q(`select * from rolling where province = ${sq(state.province)} and class in ('residential', 'business') order by window_end`);
  const host = d3.select("#rolling"); host.selectAll("*").remove();
  $("rolling-legend").innerHTML = Object.keys(EST_LAB).map((e, i) => `<span class="key"><span class="sw" style="background:${LINE[i]}"></span>${e === "same_year" ? "This year's rate change" : "Last year's rate change"}</span>`).join("");
  for (const cls of ["residential", "business"]) {
    const div = host.append("div").attr("class", "panel");
    div.append("h4").text(CLASS_LAB[cls]);
    const series = Object.keys(EST_LAB).map((e, i) => ({
      name: e === "same_year" ? "This year" : "Last year", colour: LINE[i],
      values: rows.filter((r) => r.class === cls && r.estimate === e).map((r) => ({ x: r.window_end, y: r.value, lo: r.low, hi: r.high })),
    })).filter((s) => s.values.length);
    lineChart(div, series, { width: 440, height: 200, right: 62, yDomain: [-1.4, 0.4], refs: [{ y: 0 }, { y: -1, dash: true, label: "Peak of the hill" }],
      xLabel: (v) => `${v - 4} to ${v}`, label: `${CLASS_LAB[cls]} elasticity in five-year windows` });
  }
}

// ---------- correlations with position on the hill ------------------------------------------------
function spearman(pairs) {
  const rank = (v) => {
    const idx = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]), r = new Array(v.length);
    for (let i = 0; i < idx.length;) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1; i = j + 1; }
    return r;
  };
  const a = rank(pairs.map((p) => p[0])), b = rank(pairs.map((p) => p[1])), ma = d3.mean(a), mb = d3.mean(b);
  const den = Math.sqrt(d3.sum(a, (x) => (x - ma) ** 2) * d3.sum(b, (x) => (x - mb) ** 2));
  return den > 0 ? d3.sum(a, (x, i) => (x - ma) * (b[i] - mb)) / den : null;
}
async function renderCorr() {
  const vars = variables.filter((v) => v.kind === "numeric");
  const rows = await q(`select p.class, p.rate, ${vars.map((v) => `m.${v.var}`).join(", ")} from positions p join muni m using (province, entity_id) where p.province = ${sq(state.province)} and p.rate > 0`);
  $("corr-title").textContent = `What goes with a position further along the hill, ${PROV[state.province]}`;
  $("corr-legend").innerHTML = `<span class="key"><span class="sw" style="background:var(--series-1)"></span>Higher values sit further along</span><span class="key"><span class="sw" style="background:var(--series-2)"></span>Higher values sit further back</span>`;
  const host = d3.select("#corr"); host.selectAll("*").remove();
  const classes = CLASS_ORDER.filter((c) => rows.some((r) => r.class === c));
  const stats = classes.map((cls) => {
    const rs = rows.filter((r) => r.class === cls);
    return { cls, n: rs.length, items: vars.map((v) => {
      const pairs = rs.filter((r) => r[v.var] != null && !Number.isNaN(r[v.var])).map((r) => [r[v.var], r.rate]);
      return { v, n: pairs.length, rho: pairs.length >= 20 ? spearman(pairs) : null };
    }) };
  });
  if (!stats.length) return;
  // characteristics with a value in at least one panel; each panel is then ordered on its own
  const keep = new Set(vars.filter((v) => stats.some((s) => s.items.find((d) => d.v.var === v.var).rho != null)).map((v) => v.var));
  const sorter = state.sort === "name"
    ? (a, b) => a.v.label.localeCompare(b.v.label, "en", { sensitivity: "base" })
    : (a, b) => (a.rho == null) - (b.rho == null) || (b.rho ?? 0) - (a.rho ?? 0) || a.v.label.localeCompare(b.v.label);
  const lim = Math.max(0.5, Math.ceil(d3.max(stats.flatMap((s) => s.items), (d) => Math.abs(d.rho ?? 0)) * 10) / 10);
  const f2 = (r) => d3.format("+.2f")(r).replace("-", "−");
  for (const s of stats) {
    const order = s.items.filter((d) => keep.has(d.v.var)).sort(sorter);
    const div = host.append("div").attr("class", "panel");
    div.append("h4").text(clab(s.cls));
    div.append("div").attr("class", "psub").text(`${s.n} municipalities`);
    const W = 440, rowH = 21, m = { t: 20, r: 34, b: 6, l: 198 }, H = m.t + order.length * rowH + m.b;
    const x = d3.scaleLinear([-lim, lim], [m.l, W - m.r]);
    const svg = div.append("svg").attr("viewBox", `0 0 ${W} ${H}`).attr("role", "img").attr("aria-label", `${clab(s.cls)}: rank correlation of each characteristic with position on the revenue hill`);
    const ticks = x.ticks(5);
    svg.append("g").attr("class", "grid").selectAll("line").data(ticks).join("line").attr("x1", x).attr("x2", x).attr("y1", m.t - 4).attr("y2", H - m.b);
    svg.append("g").selectAll("text").data(ticks).join("text").attr("x", x).attr("y", m.t - 9).attr("text-anchor", "middle").text((t) => (t === 0 ? "0" : f2(t).replace(/0+$/, "").replace(/\.$/, "")));
    order.forEach((d, i) => {
      const y = m.t + i * rowH, g = svg.append("g");
      g.append("text").attr("x", m.l - 8).attr("y", y + rowH / 2).attr("dy", "0.32em").attr("text-anchor", "end").text(d.v.label.length > 36 ? d.v.label.slice(0, 35) + "…" : d.v.label);
      if (d.rho == null) { g.append("text").attr("x", x(0) + 5).attr("y", y + rowH / 2).attr("dy", "0.32em").text("n/a"); }
      else {
        const x0 = x(0), x1 = x(d.rho), w = Math.max(1, Math.abs(x1 - x0));
        g.append("rect").attr("x", Math.min(x0, x1)).attr("y", y + 4).attr("width", w).attr("height", rowH - 8).attr("rx", 2).attr("fill", d.rho >= 0 ? "var(--series-1)" : "var(--series-2)");
        g.append("text").attr("class", "strong").attr("x", (d.rho >= 0 ? x1 : x0) + 4).attr("y", y + rowH / 2).attr("dy", "0.32em").text(f2(d.rho)); // negative bars: value sits right of the zero line, clear of the names
      }
      g.append("rect").attr("x", 0).attr("y", y).attr("width", W).attr("height", rowH).attr("fill", "transparent")
        .on("mousemove", (ev) => showTip(`<b>${esc(d.v.label)}</b>${d.rho == null ? "Too few municipalities with a value" : `Rank correlation with position on the hill: ${f2(d.rho)}`}<span>${d.n} of ${s.n} municipalities have a value${d.v.note ? " · " + esc(d.v.note) : ""}</span>`, ev))
        .on("mouseleave", hideTip);
    });
    svg.append("line").attr("class", "vl").attr("x1", x(0)).attr("x2", x(0)).attr("y1", m.t - 4).attr("y2", H - m.b);
  }
}

// ---------- decomposition of residential rates ------------------------------------------------------
const PIECE = {
  spending: ["Spending per resident", "More spending per resident means a higher rate."],
  transfers: ["Transfers", "Transfers from other governments cover part of spending, which lowers the rate."],
  fees: ["Fees and charges", "Sales of services, licences, permits and fines cover part of spending."],
  developer: ["Developer revenue", "Development charges and contributions cover part of spending."],
  other_revenue: ["Other revenue and surplus", "Everything else that separates spending from the property tax levy."],
  res_base: ["Home value per resident", "More residential value per resident means a lower rate for the same levy."],
  nonres_base: ["Presence of other property", "Other property shares the levy even when taxed at the same rate as homes."],
  rate_business: ["Business taxed more than homes", "A higher rate on business property lowers the residential rate further."],
  rate_energy: ["Oil, gas, utilities taxed more", "A higher rate on oil, gas and utilities property lowers the residential rate further."],
  rate_rest: ["Farm and other property rates", "Rates on farm, forest and remaining property that differ from the residential rate."],
};
const WHY_NOTE = {
  AB: "Alberta has no population figure for 2020 to 2022, so those years are not used.",
  BC: "British Columbia's transfers include capital grants and change definition around 2017, which is offset in other revenue; read its 2014 to 2019 changes in those two pieces with care.",
  ON: "Farmland and managed forest are in farm and other property, and are taxed below the residential rate.",
  QC: "Quebec's levy here covers adopted rates on residential and business property only. Service charges, sector taxes and other classes fall into other revenue, so its results are the least reliable. Rates by class begin in 2017, so only one period of change is shown.",
};
const sgn = (v) => (Math.abs(v) < 0.005 ? "0.00" : d3.format("+.2f")(v).replace("-", "−"));
const vsAvg = (t) => (Math.abs(t) < 0.005 ? "at the average" : d3.format(".0%")(Math.abs(Math.exp(t) - 1)) + (t > 0 ? " above the average" : " below the average"));
const asPct = (v) => d3.format("+.0%")(Math.exp(v) - 1).replace("-", "−");
// Horizontal bars from zero, one per piece. items: [{component, value}]; o.tip(d) returns the tooltip's second line.
function pieceBars(div, items, o) {
  const W = 440, rowH = 22, m = { t: 20, r: 40, b: 6, l: 186 }, H = m.t + items.length * rowH + m.b;
  const x = d3.scaleLinear([-o.lim, o.lim], [m.l, W - m.r]);
  const svg = div.append("svg").attr("viewBox", `0 0 ${W} ${H}`).attr("role", "img").attr("aria-label", o.label);
  const ticks = x.ticks(5);
  svg.append("g").attr("class", "grid").selectAll("line").data(ticks).join("line").attr("x1", x).attr("x2", x).attr("y1", m.t - 4).attr("y2", H - m.b);
  svg.append("g").selectAll("text").data(ticks).join("text").attr("x", x).attr("y", m.t - 9).attr("text-anchor", "middle").text((t) => (t === 0 ? "0" : d3.format("+.1f")(t).replace("-", "−")));
  items.forEach((d, i) => {
    const y = m.t + i * rowH, g = svg.append("g"), x0 = x(0), x1 = x(Math.max(-o.lim, Math.min(o.lim, d.value)));
    g.append("text").attr("x", m.l - 8).attr("y", y + rowH / 2).attr("dy", "0.32em").attr("text-anchor", "end").text(PIECE[d.component][0]);
    g.append("rect").attr("x", Math.min(x0, x1)).attr("y", y + 4).attr("width", Math.max(1, Math.abs(x1 - x0))).attr("height", rowH - 8).attr("rx", 2).attr("fill", d.value >= 0 ? "var(--series-1)" : "var(--series-2)");
    g.append("text").attr("class", "strong").attr("x", (d.value >= 0 ? x1 : x0) + 4).attr("y", y + rowH / 2).attr("dy", "0.32em").text(sgn(d.value));
    g.append("rect").attr("x", 0).attr("y", y).attr("width", W).attr("height", rowH).attr("fill", "transparent")
      .on("mousemove", (ev) => showTip(`<b>${esc(PIECE[d.component][0])}</b>${o.tip(d)}<br><span>${esc(PIECE[d.component][1])}</span>`, ev)).on("mouseleave", hideTip);
  });
  svg.append("line").attr("class", "vl").attr("x1", x(0)).attr("x2", x(0)).attr("y1", m.t - 4).attr("y2", H - m.b);
}
const niceLim = (vals, floor) => Math.max(floor, Math.ceil(d3.max(vals, (v) => Math.abs(v)) * 5) / 5);
async function renderWhy() {
  const p = sq(state.province);
  const [all, groups, mine] = await Promise.all([
    q(`select * from decomp where province = ${p} order by ord`),
    q(`select * from decomp_groups where province = ${p} order by quarter, ord`),
    state.selected ? q(`select d.*, m.name from decomp_muni d join muni m using (province, entity_id) where d.province = ${p} and d.entity_id = ${sq(state.selected)} order by ord`) : [],
  ]);
  // pieces that are zero everywhere in this province (oil and gas outside Alberta) are left out
  const live = new Set(all.concat(groups).filter((d) => Math.abs(d.value) >= 0.005).map((d) => d.component));
  const use = (rows) => rows.filter((d) => live.has(d.component));
  $("why-title").textContent = `What accounts for differences in residential rates, ${PROV[state.province]}`;
  $("why-legend").innerHTML = `<span class="key"><span class="sw" style="background:var(--series-1)"></span>Raises the rate, or moves with it</span><span class="key"><span class="sw" style="background:var(--series-2)"></span>Lowers the rate, or works against it</span>`;
  $("why-note").textContent = WHY_NOTE[state.province] || "";

  const main = d3.select("#why-main"); main.selectAll("*").remove();
  const shares = use(all.filter((d) => d.kind === "share"));
  const a = main.append("div").attr("class", "panel");
  a.append("h4").text("Share of the differences between municipalities");
  a.append("div").attr("class", "psub").text(`${fmt.int(shares[0]?.n ?? 0)} municipalities, 2017 to 2019 · shares add up to 1`);
  pieceBars(a, shares, { lim: niceLim(shares.map((d) => d.value), 1), label: "Share of the variation in residential rates that moves with each piece",
    tip: (d) => `Share ${sgn(d.value)}<br><span>${d.value >= 0 ? "Higher-rate municipalities have more of what this piece adds to the rate." : "Works against the pattern: higher-rate municipalities have more of what lowers the rate."}</span>` });

  const b = main.append("div").attr("class", "panel");
  if (mine.length) {
    const rows = use(mine), t = mine[0].total;
    b.append("h4").text(`${mine[0].name} against the provincial average`);
    b.append("div").attr("class", "psub").text(`Residential rate ${pct(mine[0].rate_pct)}, 2017 to 2019 · ${vsAvg(t)}`);
    pieceBars(b, rows, { lim: niceLim(rows.map((d) => d.value), 0.4), label: `How each piece moves ${mine[0].name}'s residential rate above or below the provincial average`,
      tip: (d) => `Pushes the rate ${d.value >= 0 ? "up" : "down"} by about ${asPct(d.value).replace(/^[+−]/, "")}<br><span>${sgn(d.value)} log points against the provincial average</span>` });
  } else {
    b.append("h4").text("A municipality against the provincial average");
    b.append("div").attr("class", "empty").text(state.selected ? "This municipality is not in the decomposition: a figure it needs is missing for 2017 to 2019." : "Find a municipality above, or select one on the Revenue hills tab, to see what moves its rate above or below the provincial average.");
  }

  const gh = d3.select("#why-groups"); gh.selectAll("*").remove();
  const glim = niceLim(use(groups).map((d) => d.value), 0.4), QN = ["Lowest-rate quarter", "Second quarter", "Third quarter", "Highest-rate quarter"];
  for (const k of [1, 2, 3, 4]) {
    const rows = use(groups.filter((d) => d.quarter === k)); if (!rows.length) continue;
    const div = gh.append("div").attr("class", "panel");
    div.append("h4").text(QN[k - 1]);
    div.append("div").attr("class", "psub").text(`${rows[0].n} municipalities · median rate ${pct(rows[0].rate_pct)} · ${vsAvg(rows[0].total)}`);
    pieceBars(div, rows, { lim: glim, label: `${QN[k - 1]}: how each piece moves the residential rate above or below the provincial average`,
      tip: (d) => `Pushes the rate ${d.value >= 0 ? "up" : "down"} by about ${asPct(d.value).replace(/^[+−]/, "")}<br><span>${sgn(d.value)} log points against the provincial average</span>` });
  }

  const ch = d3.select("#why-change"); ch.selectAll("*").remove();
  const changes = use(all.filter((d) => d.kind === "change")), clim = niceLim(changes.map((d) => d.value), 0.4);
  for (const period of [...new Set(changes.map((d) => d.period))].sort()) {
    const rows = changes.filter((d) => d.period === period);
    const div = ch.append("div").attr("class", "panel");
    div.append("h4").text(period);
    div.append("div").attr("class", "psub").text(`${fmt.int(rows[0].n)} municipalities · residential rate changed ${asPct(rows[0].total)} on average`);
    pieceBars(div, rows, { lim: clim, label: `Average change in each piece of the residential rate, ${period}`,
      tip: (d) => `Moved the rate ${d.value >= 0 ? "up" : "down"} by about ${asPct(d.value).replace(/^[+−]/, "")}<br><span>${sgn(d.value)} log points on average</span>` });
  }
}

// ---------- right rail ------------------------------------------------------------------------------
async function renderRail() {
  const rail = d3.select("#rail"); rail.selectAll("*").remove();
  const p = sq(state.province);
  if (!state.selected) {
    rail.append("h2").text(PROV[state.province]);
    rail.append("div").attr("class", "meta").text("No municipality selected");
    rail.append("p").attr("class", "hint").style("margin", "10px 0 0").text("Click a dot on a hill, or search by name, to see a municipality's profile and where it sits among others in the province.");
    return;
  }
  const id = sq(state.selected);
  const numeric = variables.filter((v) => v.kind === "numeric").map((v) => v.var);
  const [[mu], posn, dist, series] = await Promise.all([
    q(`select * from muni where province = ${p} and entity_id = ${id}`),
    q(`select p.class, p.rate, p.rate_allin, p.year, p.assess, p.tax, h.peak_rate, h.semi from positions p left join hills h on h.province = p.province and h.class = p.class and h.estimate = ${sq(state.estimate)} where p.province = ${p} and p.entity_id = ${id}`),
    q(`with u as (unpivot (select entity_id, ${numeric.map((v) => `cast(${v} as double) as ${v}`).join(", ")} from muni where province = ${p}) on ${numeric.join(", ")} into name var value v),
            r as (select *, percent_rank() over (partition by var order by v) as pr, count(*) over (partition by var) as n from u)
       select var, v, pr, n from r where entity_id = ${id}`),
    q(`select class, year, rate, assess from series where province = ${p} and entity_id = ${id} order by year`),
  ]);
  if (!mu) { state.selected = null; return renderRail(); }
  rail.append("button").attr("class", "clear").text("Clear").on("click", () => select(null));
  rail.append("h2").text(mu.name);
  rail.append("div").attr("class", "meta").text([mu.type, mu.region ? `${mu.region} area` : mu.urban_group, PROV[state.province]].filter(Boolean).join(" · "));

  rail.append("h3").text(`On the hill (${EST_LAB[state.estimate].toLowerCase()})`);
  const t = rail.append("table").attr("class", "mini");
  t.append("tr").html("<th>Class</th><th>Rate</th><th>Peak</th><th>Rate ÷ peak</th><th>Revenue vs peak</th>");
  for (const c of CLASS_ORDER) {
    const r = posn.find((d) => d.class === c); if (!r) continue;
    const has = r.peak_rate != null;
    t.append("tr").html(`<td>${clab(c)}</td><td>${pct(r.rate)}</td><td>${has ? pct(r.peak_rate) : "none"}</td><td>${has ? d3.format(".0%")(r.rate / r.peak_rate) : "n/a"}</td><td>${has ? d3.format(".0%")(rel(r.rate, r)) : "n/a"}</td>`);
  }

  const allin = CLASS_ORDER.map((c) => posn.find((d) => d.class === c)).filter((r) => r && r.rate_allin != null);
  if (allin.length) rail.append("p").attr("class", "hint").style("margin", "6px 0 0")
    .text(`Counting borough or sector taxes and service charges as well, the rate is ${allin.map((r) => `${pct(r.rate_allin)} (${CLASS_LAB[r.class].toLowerCase()})`).join(" and ")}. The hill uses adopted rates, which leave these out.`);

  rail.append("h3").text(`Compared with other ${PROV[state.province]} municipalities`);
  rail.append("p").attr("class", "hint").style("margin", "0 0 8px").text("Latest available value for each measure; the year is shown under each one. Not averaged over time.");
  const byVar = Object.fromEntries(dist.map((d) => [d.var, d]));
  let shown = 0;
  for (const v of variables.filter((x) => x.kind === "numeric")) {
    const d = byVar[v.var]; if (!d) continue; shown++;
    const pc = Math.round(d.pr * 100), row = rail.append("div").attr("class", "dist").attr("title", v.note || "");
    row.append("span").text(v.label); row.append("span").attr("class", "v").text(fv(v.var, d.v));
    const tr = row.append("div").attr("class", "track"); for (let i = 0; i < 5; i++) tr.append("i");
    tr.append("b").style("left", `${Math.max(1, Math.min(99, d.pr * 100))}%`);
    const when = v.period ? (String(v.period).startsWith("@") ? mu[String(v.period).slice(1)] : v.period) : null;
    row.append("span").attr("class", "p").text(`${when ? when + " · " : ""}${ordinal(pc)} percentile of ${d.n}${v.var === "crime" && mu.crime_shared ? " · shared with neighbours" : ""}`);
  }
  if (!shown) rail.append("p").attr("class", "hint").text("No comparison data.");

  const classes = CLASS_ORDER.filter((c) => c !== "total" && series.some((s) => s.class === c));
  const mk = (f) => classes.map((c, i) => ({ name: CLASS_LAB[c].split(",")[0], colour: LINE[i], values: f(series.filter((s) => s.class === c)) }));
  rail.append("h3").text("Tax rate over time (%)");
  rail.append("p").attr("class", "hint").style("margin", "0 0 4px").text(state.province === "AB" || state.province === "BC"
    ? "Posted rates for all purposes combined (municipal, school and other bodies), in percent of assessed value (1% equals 10 mills)."
    : "Effective rate: property tax for all purposes divided by assessed value, in percent (1% equals 10 mills). It is calculated from the levy, so it can differ from the posted mill rate.");
  lineChart(rail.append("div").attr("class", "panel"), mk((s) => s.map((d) => ({ x: d.year, y: d.rate, tip: pct(d.rate) }))), { label: "Tax rate by class over time" });
  rail.append("h3").text("Tax base over time (first year = 100)");
  rail.append("p").attr("class", "hint").style("margin", "0 0 4px").text("Assessed value in nominal dollars, not adjusted for inflation.");
  lineChart(rail.append("div").attr("class", "panel"), mk((s) => s.map((d) => ({ x: d.year, y: (100 * d.assess) / s[0].assess, tip: `${money(d.assess)} <span>(index ${d3.format(",.0f")((100 * d.assess) / s[0].assess)})</span>` }))), { yFormat: d3.format(",.0f"), label: "Tax base index by class over time" });
}

// "By property class" summary for the province, shown under the municipality card
async function renderClassCard() {
  const card = d3.select("#classcard"); card.selectAll("*").remove();
  const s = await q(`select h.class, count(*) as n, median(p.rate) as med, any_value(h.peak_rate) as peak, sum(case when p.rate > h.peak_rate then 1 else 0 end) as past
                     from positions p join hills h using (province, class) where p.province = ${sq(state.province)} and h.estimate = ${sq(state.estimate)} group by h.class`);
  card.append("h2").text("By property class");
  card.append("div").attr("class", "meta").text(`${PROV[state.province]} · ${EST_LAB[state.estimate].toLowerCase()}`);
  const t = card.append("table").attr("class", "mini").style("margin-top", "8px");
  t.append("tr").html("<th>Class</th><th>Municipalities</th><th>Median rate</th><th>Peak rate</th><th>Past peak</th>");
  for (const c of CLASS_ORDER) { const r = s.find((d) => d.class === c); if (r) t.append("tr").html(`<td>${clab(c)}</td><td>${r.n}</td><td>${pct(r.med)}</td><td>${r.peak == null ? "none" : pct(r.peak)}</td><td>${r.peak == null ? "n/a" : r.past}</td>`); }
}

function showTab() {
  for (const t of TABS) {
    $("pane-" + t).hidden = t !== state.tab;
    $("tab-" + t).setAttribute("aria-selected", String(t === state.tab));
    $("tab-" + t).tabIndex = t === state.tab ? 0 : -1;
  }
  document.querySelectorAll("#controls [data-for]").forEach((el) => { el.hidden = el.dataset.for !== state.tab; });
  document.querySelectorAll("[data-sort]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sort === state.sort)));
}

// ---------- state and wiring ----------------------------------------------------------------------------
function writeHash() {
  const h = new URLSearchParams({ p: state.province, e: state.estimate, c: state.colour });
  if (state.zoom) h.set("z", "1"); if (state.selected) h.set("m", state.selected);
  if (state.tab !== "hills") h.set("t", state.tab); if (state.sort !== "value") h.set("s", state.sort);
  history.replaceState(null, "", "#" + h.toString());
}
function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (PROV[h.get("p")]) state.province = h.get("p");
  if (EST_LAB[h.get("e")]) state.estimate = h.get("e");
  if (h.get("c") && (h.get("c") === "none" || varByName[h.get("c")])) state.colour = h.get("c");
  state.zoom = h.get("z") === "1"; state.selected = h.get("m") || null;
  if (TABS.includes(h.get("t"))) state.tab = h.get("t"); if (h.get("s") === "name") state.sort = "name";
}
async function refreshProvince() {
  const names = await q(`select entity_id, name from muni where province = ${sq(state.province)} order by name`);
  $("muni-list").innerHTML = names.map((n) => `<option value="${esc(n.name)}"></option>`).join("");
  $("search").value = ""; $("search-why").value = "";
  // colour options that have data in this province
  const avail = await q(`select ${variables.map((v) => `count(distinct ${v.var}) as ${v.var}`).join(", ")} from muni where province = ${sq(state.province)}`);
  const ok = variables.filter((v) => avail[0][v.var] > 1);
  if (state.colour !== "none" && !ok.some((v) => v.var === state.colour)) state.colour = "none";
  $("colour").innerHTML = `<option value="none">Nothing</option>` + ok.map((v) => `<option value="${v.var}">${v.label}${v.kind === "numeric" ? " (fifths)" : ""}</option>`).join("");
  $("colour").value = state.colour;
}
async function render() {
  $("province").value = state.province; $("zoom").checked = state.zoom;
  document.querySelectorAll("[data-est]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.est === state.estimate)));
  showTab(); writeHash();
  await Promise.all([renderHills(), renderRail(), renderClassCard(), renderWhy()]);
}
async function select(id) { state.selected = id; hideTip(); await render(); }

async function main() {
  try {
    await boot();
    variables = await q("select * from variables"); varByName = Object.fromEntries(variables.map((v) => [v.var, v]));
    readHash();
    $("province").innerHTML = Object.entries(PROV).map(([k, v]) => `<option value="${k}">${v}</option>`).join("");
    await refreshProvince();
    $("province").addEventListener("change", async (e) => { state.province = e.target.value; state.selected = null; await refreshProvince(); await Promise.all([render(), renderRolling(), renderCorr()]); });
    $("colour").addEventListener("change", (e) => { state.colour = e.target.value; render(); });
    $("zoom").addEventListener("change", (e) => { state.zoom = e.target.checked; render(); });
    document.querySelectorAll("[data-est]").forEach((b) => b.addEventListener("click", () => { state.estimate = b.dataset.est; render(); }));
    document.querySelectorAll("[data-sort]").forEach((b) => b.addEventListener("click", () => { state.sort = b.dataset.sort; showTab(); writeHash(); renderCorr(); }));
    document.querySelectorAll(".tabs button").forEach((b) => {
      b.addEventListener("click", () => { state.tab = b.dataset.tab; hideTip(); showTab(); writeHash(); window.scrollTo({ top: 0 }); });
      b.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        const i = (TABS.indexOf(state.tab) + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length;
        state.tab = TABS[i]; showTab(); writeHash(); $("tab-" + state.tab).focus();
      });
    });
    for (const id of ["search", "search-why"]) $(id).addEventListener("change", async (e) => {
      const hit = await q(`select entity_id from muni where province = ${sq(state.province)} and lower(name) = lower(${sq(e.target.value.trim())}) limit 1`);
      if (hit.length) select(hit[0].entity_id);
    });
    $("status").hidden = true; $("controls").hidden = false; $("layout").hidden = false;
    await Promise.all([render(), renderRolling(), renderCorr()]);
  } catch (err) {
    console.error(err);
    $("status").textContent = "The explorer could not load: " + err.message;
  }
}
main();
