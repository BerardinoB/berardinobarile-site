/* Inner Atlas: the full-page 3D map. Opens over the page from the small map's "Open in 3D"
   button (or the address #map-3d). Three layers: territories (colours), named areas inside them,
   and about 1,750 concepts. From far away the area names are shown; zooming in names more and
   more concepts. Clicking an area lists all its concepts; clicking a concept shows its links and
   a few questions to ask. A question closes the 3D map and is asked in the normal conversation.
   Drawn on a plain 2D canvas, no 3D library. */
(() => {
  "use strict";

  const page = window.AtlasPage;
  if (!page || !page.colors || !page.askFromElsewhere) {  // an older cached app.js: no 3D map yet
    const b = document.getElementById("a3-open");
    if (b) b.hidden = true;
    return;
  }
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, kids = []) => {
    const node = Object.assign(document.createElement(tag), props);
    for (const kid of [].concat(kids)) node.append(kid);
    return node;
  };
  const root = $("a3"), canvas = $("a3-canvas"), tip = $("a3-tip"), card = $("a3-card");
  const openBtn = $("a3-open");
  if (!root || !canvas || !openBtn) return;
  const ctx = canvas.getContext("2d");
  const HASH = "#map-3d";
  const WORLD = 560;          // layout units (about -1..1) to world units
  const SIZE = 1.0;           // node radius on screen per unit of perspective scale
  const HOME = 1150;          // camera distance of the whole map
  const NEAR_NODE = 230;      // camera distance when a concept is chosen
  const NEAR_AREA = 520;      // camera distance when an area is chosen
  const MAX_LABELS = 220;
  const SANS = "Inter, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
  const SERIF = "Fraunces, Georgia, serif";
  const T = (k, fallback) => { const v = page.T(k); return v === undefined || v === k ? fallback : v; };

  const view = {
    data: null, loading: null, open: false, pushed: false,
    w: 0, h: 0, dpr: 1,
    rot: null, dist: HOME, target: [0, 0, 0],   // rot: camera turn as a 3x3 matrix, row by row
    fly: null,             // camera animation {from, to, t0, ms}
    spin: true,            // slow turn until the visitor touches the map
    hover: null, sel: null, group: null, area: null, lit: new Set(), litAt: 0,
    proj: [], order: [], areaBoxes: [],
    pointers: new Map(), drag: null, raf: null, last: 0,
  };

  /* ------------------------------------------------------------ data */
  function load() {
    if (view.loading) return view.loading;
    view.loading = fetch("data/atlas3d.json", { cache: "no-cache" })
      .then((r) => { if (!r.ok) throw new Error("http " + r.status); return r.json(); })
      .then((data) => {
        data.nodes.forEach((n, i) => {
          n.i = i;
          n.pos = n.p.map((v) => v * WORLD);
          n.r = 1.6 + Math.sqrt(n.w) * 0.9;
          n.nb = new Set();
        });
        for (const [a, b] of data.edges) { data.nodes[a].nb.add(b); data.nodes[b].nb.add(a); }
        data.areas = (data.areas || []).map((a, i) => Object.assign(a, { i, pos: a.p.map((v) => v * WORLD), members: [] }));
        for (const n of data.nodes) if (n.a !== undefined && data.areas[n.a]) data.areas[n.a].members.push(n);
        data.byName = new Map(data.nodes.map((n) => [n.name.toLowerCase(), n]));
        // labels shown at rest: only the concepts drawn on by the most talks
        data.bigW = data.nodes.map((n) => n.w).sort((a, b) => b - a)[Math.min(23, data.nodes.length - 1)];
        view.data = data;
        fillSearch();
        renderLegend();
        return data;
      });
    view.loading.catch(() => { view.loading = null; });
    return view.loading;
  }

  const it = () => page.state.lang === "it";
  const label = (n) => (it() && n.it ? n.it : n.name);
  const about = (n) => (it() && n.about_it ? n.about_it : n.about);
  const areaName = (a) => (a ? (it() && a.it ? a.it : a.en) : "");
  const colour = (g) => page.colors[g % page.colors.length];

  /* ------------------------------------------------------------ open and close */
  async function open(fromHash = false) {
    if (view.open) return;
    view.open = true;
    root.hidden = false;
    document.body.classList.add("a3-on");
    if (!fromHash) { history.pushState({ a3: 1 }, "", location.pathname + location.search + HASH); view.pushed = true; }
    $("a3-status").textContent = T("a3Loading", "Loading the map…");
    $("a3-status").hidden = false;
    resize();
    try {
      await load();
      $("a3-status").hidden = true;
    } catch (_) {
      $("a3-status").textContent = T("a3Error", "The 3D map could not be loaded.");
      return;
    }
    if (!view.open) return;
    lightFromPage();
    view.spin = !page.reduceMotion;
    resize();
    loop();
    $("a3-close").focus({ preventScroll: true });
  }

  // Close the 3D map; `then` runs once the page is back (used to ask a question in the chat).
  function close(then) {
    if (!view.open) return;
    if (view.pushed && location.hash === HASH) {
      view.after = then || null;
      history.back();      // popstate finishes the close
      return;
    }
    finishClose();
    if (location.hash === HASH) history.replaceState(null, "", location.pathname + location.search);
    if (then) setTimeout(then, 0);
  }

  function finishClose() {
    view.open = false;
    view.pushed = false;
    root.hidden = true;
    document.body.classList.remove("a3-on");
    tip.hidden = true;
    if (view.raf) cancelAnimationFrame(view.raf);
    view.raf = null;
    openBtn.focus({ preventScroll: true });
  }

  window.addEventListener("popstate", () => {
    if (location.hash === HASH) { open(true); return; }
    if (view.open) {
      finishClose();
      const then = view.after;
      view.after = null;
      if (then) setTimeout(then, 0);
    }
  });

  function askInChat(question) {
    close(() => page.askFromElsewhere(question));
  }

  /* ------------------------------------------------------------ camera */
  function resize() {
    const rect = root.getBoundingClientRect();
    view.dpr = Math.min(window.devicePixelRatio || 1, 2);
    view.w = rect.width; view.h = rect.height;
    canvas.width = Math.round(view.w * view.dpr);
    canvas.height = Math.round(view.h * view.dpr);
    ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    centre();
    draw();
  }

  // The point the camera looks at sits in the middle of the free space: left of the card on wide
  // screens, above it on phones.
  function centre() {
    view.cx = view.w / 2;
    view.cy = view.h / 2;
    if (card.hidden) return;
    const r = card.getBoundingClientRect(), box = root.getBoundingClientRect();
    if (view.w > 760) view.cx = Math.max(160, (r.left - box.left) / 2);
    else view.cy = Math.max(120, (r.top - box.top + 110) / 2);
  }

  /* The camera turns freely (no up/down limit, no fixed axis): its turn is a rotation matrix that
     each drag rotates a little more, around the screen's own axes. The point it turns around
     (view.target) can be moved anywhere: drag with the right button / Shift / two fingers, or
     zoom toward the pointer. Zooming in past the closest distance flies the camera through the map. */
  const MIN_DIST = 60, MAX_DIST = 3800;
  const clampDist = (v) => Math.max(MIN_DIST, Math.min(MAX_DIST, v));
  const rotX = (a) => { const c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, c, -s, 0, s, c]; };
  const rotY = (a) => { const c = Math.cos(a), s = Math.sin(a); return [c, 0, -s, 0, 1, 0, s, 0, c]; };
  const mul = (A, B) => {
    const C = new Array(9);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++)
      C[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
    return C;
  };
  // keep the matrix a clean rotation after many small turns
  const tidy = (R) => {
    let a = R.slice(0, 3), b = R.slice(3, 6);
    const na = Math.hypot(...a); a = a.map((v) => v / na);
    const d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    b = b.map((v, i) => v - d * a[i]);
    const nb = Math.hypot(...b); b = b.map((v) => v / nb);
    const c = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    return [...a, ...b, ...c];
  };
  const homeRot = () => mul(rotX(-0.25), rotY(0.6));
  view.rot = homeRot();
  // camera space (right, down, forward) to world space
  const toWorld = (v) => {
    const R = view.rot;
    return [R[0] * v[0] + R[3] * v[1] + R[6] * v[2], R[1] * v[0] + R[4] * v[1] + R[7] * v[2], R[2] * v[0] + R[5] * v[1] + R[8] * v[2]];
  };
  const focal = () => Math.min(view.w, view.h) * 0.95;

  function turn(ax, ay) {           // ax: around the screen's vertical, ay: around its horizontal
    view.rot = tidy(mul(mul(rotX(ay), rotY(ax)), view.rot));
  }
  function pan(dx, dy) {            // move the turning point so the map follows the pointer
    const s = focal() / view.dist;
    const w = toWorld([dx / s, dy / s, 0]);
    for (let i = 0; i < 3; i++) view.target[i] -= w[i];
  }
  // zoom by `factor` (<1 = closer) keeping the spot under (x, y) in place; past the closest
  // distance, fly forward along the line through the pointer
  function zoomAt(factor, x, y) {
    const f = focal(), s = f / view.dist;
    const want = view.dist * factor;
    const nd = clampDist(want);
    const w = toWorld([(x - view.cx) / s, (y - view.cy) / s, 0]);
    const k = 1 - nd / view.dist;
    for (let i = 0; i < 3; i++) view.target[i] += w[i] * k;
    if (want < MIN_DIST && factor < 1) {
      const ray = [(x - view.cx) / f, (y - view.cy) / f, 1];
      const n = Math.hypot(...ray);
      const step = toWorld(ray.map((v) => v / n));
      const go = Math.max(4, (MIN_DIST - want) * 2);
      for (let i = 0; i < 3; i++) view.target[i] += step[i] * go;
    }
    view.dist = nd;
  }

  function project(p) {
    const x0 = p[0] - view.target[0], y0 = p[1] - view.target[1], z0 = p[2] - view.target[2];
    const R = view.rot;
    const x1 = R[0] * x0 + R[1] * y0 + R[2] * z0;
    const y1 = R[3] * x0 + R[4] * y0 + R[5] * z0;
    const z1 = R[6] * x0 + R[7] * y0 + R[8] * z0;
    const depth = z1 + view.dist;
    const s = depth > 20 ? focal() / depth : 0;
    return [view.cx + x1 * s, view.cy + y1 * s, depth, s];
  }

  function flyTo(pos, dist) {
    const to = { target: pos ? pos.slice() : [0, 0, 0], dist: pos ? dist : HOME };
    const from = { target: view.target.slice(), dist: view.dist };
    if (page.reduceMotion) { view.target = to.target; view.dist = to.dist; draw(); return; }
    view.fly = { from, to, t0: performance.now(), ms: 900 };
    loop();
  }

  function stepFly(t) {
    const f = view.fly;
    if (!f) return;
    let k = Math.min(1, (t - f.t0) / f.ms);
    k = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    for (let i = 0; i < 3; i++) view.target[i] = f.from.target[i] + (f.to.target[i] - f.from.target[i]) * k;
    view.dist = f.from.dist + (f.to.dist - f.from.dist) * k;
    if (k >= 1) view.fly = null;
  }

  /* ------------------------------------------------------------ drawing */
  function loop() {
    if (view.raf || !view.open) return;
    const step = (t) => {
      view.raf = null;
      if (!view.open) return;
      const dt = view.last ? Math.min(64, t - view.last) : 16;
      view.last = t;
      if (view.spin && !view.drag && !view.fly) view.rot = mul(view.rot, rotY(dt * 0.00005));
      stepFly(t);
      draw(t);
      // keep animating while something moves; otherwise redraw only on input
      if (view.spin || view.fly || view.lit.size || view.sel) view.raf = requestAnimationFrame(step);
      else view.last = 0;
    };
    view.raf = requestAnimationFrame(step);
  }

  function focusSet() {
    if (view.sel) return new Set([view.sel.i, ...view.sel.nb]);
    if (view.hover) return new Set([view.hover.i, ...view.hover.nb]);
    return null;
  }

  const overlaps = (box, boxes) => boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);

  function draw(t = performance.now()) {
    const d = view.data;
    ctx.clearRect(0, 0, view.w, view.h);
    if (!d || !view.w) return;
    const P = d.nodes.map((n) => project(n.pos));
    view.proj = P;
    const focus = focusSet();
    const group = view.group, area = view.area;
    const lit = view.lit;
    const dmin = view.dist - WORLD * 1.2, dmax = view.dist + WORLD * 1.4;
    const fog = (depth) => 1 - 0.78 * Math.min(1, Math.max(0, (depth - dmin) / (dmax - dmin)));
    const quiet = (i) => {
      const n = d.nodes[i];
      if (focus) return !focus.has(i);
      if (area !== null) return n.a !== area;
      return group !== null && n.g !== group;
    };
    const centreNode = view.sel || view.hover;

    // links: the quiet ones in a few batches (one stroke each), the lit ones one by one
    const buckets = [[], [], [], [], [], []];
    const hotLinks = [];
    for (const [a, b] of d.edges) {
      const pa = P[a], pb = P[b];
      if (!pa[3] || !pb[3]) continue;
      const hot = (centreNode && (centreNode.i === a || centreNode.i === b)) || (lit.has(a) && lit.has(b));
      if (hot) { hotLinks.push([a, b]); continue; }
      const f = fog((pa[2] + pb[2]) / 2);
      const q = quiet(a) || quiet(b);
      buckets[(q ? 3 : 0) + Math.min(2, Math.floor(f * 3))].push([pa, pb]);
    }
    ctx.lineWidth = 1;
    ctx.strokeStyle = "#22202b";
    buckets.forEach((list, k) => {
      if (!list.length) return;
      const level = (k % 3 + 0.5) / 3;
      ctx.globalAlpha = (k >= 3 ? 0.025 : 0.1) * level;
      ctx.beginPath();
      for (const [pa, pb] of list) { ctx.moveTo(pa[0], pa[1]); ctx.lineTo(pb[0], pb[1]); }
      ctx.stroke();
    });
    for (const [a, b] of hotLinks) {
      const pa = P[a], pb = P[b];
      ctx.beginPath();
      ctx.moveTo(pa[0], pa[1]);
      ctx.lineTo(pb[0], pb[1]);
      ctx.strokeStyle = colour(d.nodes[centreNode && (centreNode.i === a || centreNode.i === b) ? centreNode.i : a].g);
      ctx.globalAlpha = 0.75 * fog((pa[2] + pb[2]) / 2) + 0.15;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // nodes, far ones first
    const order = d.nodes.map((n) => n.i).filter((i) => P[i][3]).sort((x, y) => P[y][2] - P[x][2]);
    view.order = order;
    const pulse = page.reduceMotion ? 0.5 : (Math.sin((t - view.litAt) * 0.004) + 1) / 2;
    for (const i of order) {
      const n = d.nodes[i], [x, y, depth, s] = P[i];
      if (x < -40 || y < -40 || x > view.w + 40 || y > view.h + 40) continue;
      const r = Math.max(1.2, n.r * s * SIZE);
      const f = fog(depth);
      const c = colour(n.g);
      if (lit.has(i)) {
        ctx.globalAlpha = (0.16 + 0.14 * pulse) * f;
        ctx.fillStyle = c;
        ctx.beginPath(); ctx.arc(x, y, r + 7 + 5 * pulse, 0, Math.PI * 2); ctx.fill();
      }
      ctx.globalAlpha = (quiet(i) ? 0.14 : 1) * f;
      ctx.fillStyle = c;
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      if (r > 2.4 || (view.sel && view.sel.i === i)) {
        ctx.strokeStyle = view.sel && view.sel.i === i ? "#22202b" : "#fbf8f2";
        ctx.lineWidth = view.sel && view.sel.i === i ? 2.4 : 1;
        ctx.stroke();
      }
    }

    const boxes = [];
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    // area names: strong from far away, fading as the camera comes close to the concepts
    view.areaBoxes = [];
    const farness = Math.max(0, Math.min(1, (view.dist - 380) / 520));
    if (d.areas.length && !focus) {
      const items = d.areas.map((a) => [a, project(a.pos)]).filter(([, p]) => p[3])
        .sort((x, y) => y[0].n - x[0].n);
      for (const [a, p] of items) {
        let alpha = farness * fog(p[2]);
        if (area !== null) alpha = a.i === area ? 1 : alpha * 0.2;
        else if (group !== null && a.g !== group) alpha *= 0.15;
        if (alpha < 0.12) continue;
        const size = 10.5 + Math.min(3.5, a.n / 18) + (a.i === area ? 2 : 0);
        ctx.font = `600 ${size}px ${SANS}`;
        const text = areaName(a).toUpperCase();
        const tw = ctx.measureText(text).width;
        const box = [p[0] - tw / 2 - 5, p[1] - size / 2 - 4, p[0] + tw / 2 + 5, p[1] + size / 2 + 4];
        if (a.i !== area && overlaps(box, boxes)) continue;
        boxes.push(box);
        view.areaBoxes.push([box, a]);
        ctx.globalAlpha = alpha;
        ctx.lineWidth = 5; ctx.strokeStyle = "rgba(243,237,226,.92)"; ctx.lineJoin = "round";
        ctx.strokeText(text, p[0], p[1]);
        ctx.fillStyle = colour(a.g);
        ctx.fillText(text, p[0], p[1]);
        ctx.globalAlpha = alpha * 0.55;
        ctx.fillStyle = "#22202b";
        ctx.fillText(text, p[0], p[1]);
      }
    }

    // concept names: the important ones first, more of them the closer the camera, never two on top
    const want = [];
    for (const i of order) {
      const n = d.nodes[i], [x, y, depth, s] = P[i];
      if (x < 0 || y < 0 || x > view.w || y > view.h) continue;
      const important = (view.sel && view.sel.i === i) || (view.hover && view.hover.i === i);
      const near = focus && focus.has(i);
      const f = fog(depth);
      const onScreen = n.r * s * SIZE;
      let rank = 0;
      if (important) rank = 4;
      else if (lit.has(i) || near) rank = 3;
      else if (!focus && area !== null && n.a === area) rank = 2;
      else if (!focus && area === null && (group === null || n.g === group)) {
        if (onScreen >= 4.2 && f > 0.45) rank = 1.5;                 // close enough to read
        else if (n.w >= d.bigW && farness < 0.85 && f > 0.5) rank = 1; // the main concepts
      }
      if (rank) want.push([i, rank, onScreen]);
    }
    want.sort((a, b) => b[1] - a[1] || b[2] - a[2]);
    let drawn = 0;
    ctx.textBaseline = "top";
    for (const [i, rank] of want) {
      if (drawn >= MAX_LABELS && rank < 3) break;
      const n = d.nodes[i], [x, y, depth, s] = P[i];
      const size = rank === 4 ? 17 : rank >= 2 ? 13.5 : 12;
      ctx.font = `italic ${rank === 4 ? 500 : 400} ${size}px ${SERIF}`;
      const text = label(n);
      const tw = ctx.measureText(text).width;
      const ty = y + Math.max(1.2, n.r * s * SIZE) + 3;
      const box = [x - tw / 2 - 3, ty - 1, x + tw / 2 + 3, ty + size + 2];
      if (rank < 4 && overlaps(box, boxes)) continue;
      boxes.push(box);
      drawn++;
      ctx.globalAlpha = rank >= 3 ? 1 : 0.88 * fog(depth) + 0.12;
      ctx.lineWidth = 4; ctx.strokeStyle = "rgba(243,237,226,.94)"; ctx.lineJoin = "round";
      ctx.strokeText(text, x, ty);
      ctx.fillStyle = "#22202b";
      ctx.fillText(text, x, ty);
    }
    ctx.globalAlpha = 1;
  }

  /* ------------------------------------------------------------ picking and the cards */
  function pick(x, y) {
    const d = view.data;
    if (!d) return null;
    for (let k = view.order.length - 1; k >= 0; k--) {  // nearest to the camera first
      const i = view.order[k], [px, py, , s] = view.proj[i];
      const r = Math.max(1.2, d.nodes[i].r * s * SIZE) + 6;
      if (Math.hypot(px - x, py - y) <= r) return d.nodes[i];
    }
    return null;
  }

  function pickArea(x, y) {
    for (const [b, a] of view.areaBoxes) if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]) return a;
    return null;
  }

  function select(n, fly = true) {
    view.sel = n;
    view.spin = false;
    if (n && view.area !== null && n.a !== view.area) view.area = null;
    if (fly) flyTo(n ? n.pos : null, NEAR_NODE);
    renderCard();
    draw();
    loop();
  }

  function selectArea(a) {
    view.sel = null;
    view.area = a ? a.i : null;
    view.spin = false;
    if (a) flyTo(a.pos, NEAR_AREA);
    renderCard();
    draw();
    loop();
  }

  const chip = (m) => el("button", { type: "button", className: "chip", onclick: () => select(m) },
                         [el("i", { style: `background:${colour(m.g)}` }), label(m)]);

  function renderCard() {
    const d = view.data;
    const n = view.sel;
    const a = !n && view.area !== null && d ? d.areas[view.area] : null;
    if (!n && !a) { card.hidden = true; card.replaceChildren(); centre(); return; }
    const kids = [el("button", { type: "button", className: "a3-card-x", ariaLabel: T("a3CardClose", "Close"), textContent: "×",
                                 onclick: () => { if (n) select(null, false); else selectArea(null); flyTo(null); } })];
    if (a) {
      kids.push(el("p", { className: "a3-terr" }, [el("i", { style: `background:${colour(a.g)}` }), page.topicName(a.g)]));
      kids.push(el("h3", { textContent: areaName(a) }));
      kids.push(el("p", { className: "a3-label", textContent: T("a3AreaConcepts", it() ? "Concetti in quest'area" : "Concepts in this area") }));
      const chips = el("div", { className: "a3-links" });
      for (const m of a.members.slice().sort((x, y) => y.w - x.w)) chips.append(chip(m));
      kids.push(chips);
    } else {
      const ar = n.a !== undefined ? d.areas[n.a] : null;
      const terr = page.topicName(n.g) + (ar ? " · " + areaName(ar) : "");
      const qs = (n.q && (n.q[page.state.lang] || n.q.en)) || [];
      kids.push(el("p", { className: "a3-terr" }, [el("i", { style: `background:${colour(n.g)}` }), terr]));
      kids.push(el("h3", { textContent: label(n) }));
      kids.push(el("p", { className: "a3-about", textContent: about(n) || "" }));
      kids.push(el("p", { className: "a3-label", textContent: T("a3Ask", "Questions you could ask") }));
      const list = el("ul", { className: "a3-questions" });
      for (const q of qs) {
        list.append(el("li", {}, el("button", { type: "button", textContent: q, onclick: () => askInChat(q) })));
      }
      list.append(el("li", {}, el("button", { type: "button", className: "plain", textContent: page.T("tellMe")(label(n)),
                                              onclick: () => askInChat(page.T("tellMe")(label(n))) })));
      kids.push(list);
      const nb = [...n.nb].map((i) => d.nodes[i]).sort((x, y) => y.w - x.w);
      if (nb.length) {
        kids.push(el("p", { className: "a3-label", textContent: T("a3Linked", "Connected to") }));
        const chips = el("div", { className: "a3-links" });
        for (const m of nb) chips.append(chip(m));
        kids.push(chips);
      }
      if (ar) {
        const others = ar.members.filter((m) => m !== n && !n.nb.has(m.i)).sort((x, y) => y.w - x.w).slice(0, 12);
        if (others.length) {
          kids.push(el("p", { className: "a3-label", textContent: T("a3SameArea", it() ? "Nella stessa area" : "In the same area") }));
          const chips = el("div", { className: "a3-links" });
          for (const m of others) chips.append(chip(m));
          kids.push(chips);
        }
      }
    }
    card.replaceChildren(...kids);
    card.hidden = false;
    card.scrollTop = 0;
    centre();
  }

  function showTip(n, x, y) {
    if (!n || view.sel === n) { tip.hidden = true; return; }
    tip.replaceChildren(el("strong", { textContent: label(n) }), el("span", { textContent: about(n) || "" }));
    tip.hidden = false;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    tip.style.left = Math.min(Math.max(8, x + 14), view.w - tw - 8) + "px";
    tip.style.top = (y + 18 + th > view.h ? y - th - 12 : y + 18) + "px";
  }

  /* ------------------------------------------------------------ input */
  const local = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };

  // drag modes: "turn" (left button, one finger) or "pan" (right/middle button, Shift, Ctrl, Cmd)
  const newDrag = (x, y, mode, moved = false) => ({ x0: x, y0: y, lx: x, ly: y, mode, moved, pinch: 0, mid: null });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    view.pointers.set(e.pointerId, local(e));
    const [x, y] = local(e);
    const panMode = e.button === 1 || e.button === 2 || e.shiftKey || e.ctrlKey || e.metaKey;
    if (view.drag && view.pointers.size === 2) view.drag.moved = true;  // second finger: pinch
    else view.drag = newDrag(x, y, panMode ? "pan" : "turn");
    view.spin = false;
    view.fly = null;
  });
  function pinchDist() {
    const [a, b] = [...view.pointers.values()];
    return Math.hypot(a[0] - b[0], a[1] - b[1]);
  }
  function pinchMid() {
    const [a, b] = [...view.pointers.values()];
    return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  }
  canvas.addEventListener("pointermove", (e) => {
    const [x, y] = local(e);
    if (view.pointers.has(e.pointerId)) view.pointers.set(e.pointerId, [x, y]);
    const g = view.drag;
    if (g) {
      if (view.pointers.size >= 2) {
        // two fingers: spread to zoom toward the fingers, move together to slide the map
        const pd = Math.max(20, pinchDist()), mid = pinchMid();
        if (g.pinch && g.mid) {
          zoomAt(g.pinch / pd, mid[0], mid[1]);
          pan(mid[0] - g.mid[0], mid[1] - g.mid[1]);
        }
        g.pinch = pd; g.mid = mid;
        g.moved = true;
      } else {
        const dx = x - g.lx, dy = y - g.ly;
        g.lx = x; g.ly = y;
        if (Math.hypot(x - g.x0, y - g.y0) > 4) g.moved = true;
        if (g.mode === "pan") pan(dx, dy);
        else turn(dx * 0.006, dy * 0.006);
      }
      tip.hidden = true;
      draw();
      return;
    }
    const n = pick(x, y);
    const a = n ? null : pickArea(x, y);
    canvas.style.cursor = n || a ? "pointer" : "grab";
    if (n !== view.hover) { view.hover = n; draw(); }
    showTip(n, x, y);
  });
  const endPointer = (e) => {
    const g = view.drag;
    view.pointers.delete(e.pointerId);
    if (!g) return;
    if (view.pointers.size === 0) {
      view.drag = null;
      if (!g.moved && e.type === "pointerup") {
        const [x, y] = local(e);
        const n = pick(x, y);
        tip.hidden = true;
        if (n) select(n);
        else {
          const a = pickArea(x, y);
          if (a) selectArea(a);
          else if (view.sel) select(null, false);
        }
      }
      draw();
    } else {
      // one finger left after a pinch: continue as a turn from here
      const [x, y] = [...view.pointers.values()][0];
      view.drag = newDrag(x, y, "turn", true);
    }
  };
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener("pointerleave", () => { if (!view.drag) { view.hover = null; tip.hidden = true; draw(); } });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    view.spin = false;
    view.fly = null;
    const [x, y] = local(e);
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    zoomAt(Math.exp(Math.max(-120, Math.min(120, dy)) * 0.0012), x, y);
    tip.hidden = true;
    draw();
  }, { passive: false });
  // double-click empty space: zoom in toward that spot
  canvas.addEventListener("dblclick", (e) => {
    const [x, y] = local(e);
    if (pick(x, y) || pickArea(x, y)) return;
    view.spin = false;
    zoomAt(0.55, x, y);
    draw();
  });

  root.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      if (view.sel) { select(null, false); if (view.area === null) flyTo(null); }
      else if (view.area !== null) { selectArea(null); flyTo(null); }
      else close();
      return;
    }
    if (e.target.closest("input, button")) return;
    // arrows turn (with Shift they slide the map), W/S fly forward/back, A/D/Q/E slide
    const k = { ArrowLeft: [-0.12, 0], ArrowRight: [0.12, 0], ArrowUp: [0, -0.1], ArrowDown: [0, 0.1] }[e.key];
    const step = 40;
    const slide = { a: [step, 0], d: [-step, 0], q: [0, -step], e: [0, step] }[e.key.toLowerCase()];
    if (k) {
      e.preventDefault(); view.spin = false; view.fly = null;
      if (e.shiftKey) pan(-k[0] * 400, -k[1] * 400); else turn(k[0], k[1]);
      draw();
    } else if (slide && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault(); view.spin = false; view.fly = null; pan(slide[0], slide[1]); draw();
    }
    const zin = e.key === "+" || e.key === "=" || e.key.toLowerCase() === "w";
    const zout = e.key === "-" || e.key.toLowerCase() === "s";
    if ((zin || zout) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault(); view.spin = false; view.fly = null;
      zoomAt(zin ? 1 / 1.15 : 1.15, view.cx, view.cy);
      draw();
    }
  });
  // keep keyboard focus inside the dialog
  root.addEventListener("focusout", () => setTimeout(() => {
    if (view.open && !root.contains(document.activeElement)) $("a3-close").focus({ preventScroll: true });
  }, 0));

  /* ------------------------------------------------------------ search, legend, buttons */
  function fillSearch() {
    const dl = $("a3-names");
    const names = view.data.nodes.map((n) => label(n)).concat(view.data.areas.map((a) => areaName(a)));
    dl.replaceChildren(...[...new Set(names)].sort((a, b) => a.localeCompare(b, page.state.lang))
      .map((s) => el("option", { value: s })));
  }
  $("a3-search").addEventListener("change", (e) => {
    const v = e.target.value.trim().toLowerCase();
    if (!v || !view.data) return;
    const d = view.data;
    const n = d.nodes.find((m) => label(m).toLowerCase() === v);
    const a = n ? null : d.areas.find((m) => areaName(m).toLowerCase() === v);
    const loose = n || a ? null : d.nodes.find((m) => label(m).toLowerCase().includes(v));
    if (n || loose) select(n || loose);
    else if (a) selectArea(a);
    else return;
    e.target.value = ""; e.target.blur();
  });

  function renderLegend() {
    const ul = $("a3-legend");
    ul.replaceChildren();
    if (!view.data) return;
    const used = new Set(view.data.nodes.map((n) => n.g));
    [...used].sort((a, b) => a - b).forEach((g) => {
      const b = el("button", { type: "button" }, [el("i", { style: `background:${colour(g)}` }), page.topicName(g)]);
      b.setAttribute("aria-pressed", String(view.group === g));
      b.addEventListener("click", () => {
        view.group = view.group === g ? null : g;
        if (view.area !== null) { view.area = null; renderCard(); }
        renderLegend();
        draw();
      });
      ul.append(el("li", {}, b));
    });
  }

  function lightFromPage() {
    const names = page.litConcepts();
    view.lit = new Set(names.map((s) => view.data.byName.get(s.toLowerCase())).filter(Boolean).map((n) => n.i));
    view.litAt = performance.now();
  }

  openBtn.addEventListener("click", () => open());
  $("a3-close").addEventListener("click", () => close());
  $("a3-reset").addEventListener("click", () => {
    view.group = null;
    view.area = null;
    renderLegend();
    select(null, false);
    flyTo(null);
    view.rot = homeRot();
  });
  new ResizeObserver(() => { if (view.open) resize(); }).observe(root);
  page.onLang(() => {
    if (!view.data) return;
    fillSearch();
    renderLegend();
    renderCard();
    draw();
  });
  if (location.hash === HASH) open(true);
})();
