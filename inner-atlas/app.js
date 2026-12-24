/* Inner Atlas front end: the concept map, the territories and the conversation.
   No cookies and no storage; the conversation id lives only in this page. */
(() => {
  "use strict";

  const API = (window.ATLAS_CONFIG && window.ATLAS_CONFIG.API_URL || "").replace(/\/$/, "");
  const COLORS = ["#b9532f", "#3f607e", "#7a4a6b", "#c98e2b", "#5f7f63", "#8c5a3c",
                  "#4f7a83", "#a0475e", "#6b6f2e", "#55507a", "#9a6b1f", "#3d6b56"];
  const I18N = window.ATLAS_I18N;
  const LANGS = ["en", "it"];
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const PHONE = window.matchMedia("(max-width: 640px)");  // same breakpoint as the phone-only CSS
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, kids = []) => {
    const node = Object.assign(document.createElement(tag), props);
    for (const kid of [].concat(kids)) node.append(kid);
    return node;
  };

  const state = { atlas: null, it: null, conv: null, busy: false, online: null, status: ["", "checking"],
                  nodeByName: new Map(), lang: pickLang() };
  const T = (key) => I18N[state.lang][key];
  const langListeners = [];  // voice.js re-renders its own live text here

  /* ------------------------------------------------------------ language */
  function pickLang() {
    const asked = new URLSearchParams(location.search).get("lang");
    if (LANGS.includes(asked)) return asked;
    return (navigator.language || "").toLowerCase().startsWith("it") ? "it" : "en";
  }

  function applyLang(lang) {
    state.lang = lang;
    document.documentElement.lang = lang;
    document.title = T("docTitle");
    document.querySelectorAll("[data-i18n]").forEach((n) => { n.textContent = T(n.dataset.i18n); });
    document.querySelectorAll("[data-i18n-html]").forEach((n) => { n.innerHTML = T(n.dataset.i18nHtml); });
    document.querySelectorAll("[data-i18n-aria]").forEach((n) => n.setAttribute("aria-label", T(n.dataset.i18nAria)));
    document.querySelectorAll("[data-i18n-placeholder]").forEach((n) => { n.placeholder = T(n.dataset.i18nPlaceholder); });
    document.querySelectorAll(".lang button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.lang === lang)));
    const url = new URL(location.href);
    url.searchParams.set("lang", lang);
    history.replaceState(null, "", url);
    const fmt = lang === "it" ? "it-IT" : "en-US";
    document.querySelectorAll("[data-count]").forEach((dd) => {
      const v = state.atlas && state.atlas.counts[dd.dataset.count];
      if (v != null) dd.textContent = Number(v).toLocaleString(fmt);
    });
    setStatus(...state.status);
    renderPrompts();
    if (state.atlas) {
      labelNodes();
      renderLegend(state.atlas);
      renderTerritories(state.atlas);
      renderConceptButtons(state.atlas);
      MapView.draw();
    }
    langListeners.forEach((fn) => { try { fn(lang); } catch (_) { /* a listener must not break the page */ } });
  }

  // Italian names and descriptions come from data/atlas.it.json; English is the original.
  function topicText(t) {
    const it = state.lang === "it" && state.it && state.it.topics[t.id];
    return it ? it : { name: t.name, summary: t.summary };
  }
  function labelNodes() {
    for (const n of state.atlas.nodes) {
      const it = state.lang === "it" && state.it && state.it.nodes[n.name];
      n.label = it && it.name ? it.name : n.name;
      n.aboutText = it && it.about ? it.about : n.about;
    }
  }

  /* ------------------------------------------------------------ contour lines in the hero */
  function drawContours() {
    const svg = $("contours");
    const w = 1600, h = 800;
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.setAttribute("preserveAspectRatio", "xMidYMid slice");
    const centres = [[260, 640, 13, 0.9], [1360, 180, 15, 2.1], [820, 900, 9, 4.2]];
    let paths = "";
    for (const [cx, cy, rings, seed] of centres) {
      for (let k = 1; k <= rings; k++) {
        const r = k * 34;
        let d = "";
        for (let i = 0; i <= 72; i++) {
          const a = (i / 72) * Math.PI * 2;
          const wob = 1 + 0.13 * Math.sin(a * 3 + seed + k * 0.35) + 0.07 * Math.sin(a * 5 - seed * 1.7 + k * 0.2);
          const x = cx + Math.cos(a) * r * wob * 1.25;
          const y = cy + Math.sin(a) * r * wob * 0.85;
          d += (i ? "L" : "M") + x.toFixed(1) + " " + y.toFixed(1);
        }
        paths += `<path d="${d}Z"${k % 5 === 0 ? ' class="accent"' : ""}/>`;
      }
    }
    svg.innerHTML = paths;
  }

  /* ------------------------------------------------------------ data */
  async function loadAtlas() {
    const [res, resIt] = await Promise.all([
      fetch("data/atlas.json", { cache: "no-cache" }),
      fetch("data/atlas.it.json", { cache: "no-cache" }).catch(() => null),
    ]);
    const atlas = await res.json();
    state.it = resIt && resIt.ok ? await resIt.json().catch(() => null) : null;
    state.atlas = atlas;
    atlas.nodes.forEach((n, i) => { n.i = i; n.phase = (i * 2.399) % (Math.PI * 2); state.nodeByName.set(n.name.toLowerCase(), n); });
    applyLang(state.lang);
    MapView.init(atlas);
  }

  function renderLegend(atlas) {
    const legend = $("legend");
    legend.replaceChildren();
    const used = new Set(atlas.nodes.map((n) => n.g));
    atlas.topics.forEach((t, g) => {
      if (!used.has(g)) return;
      legend.append(el("li", {}, [el("i", { style: `background:${COLORS[g % COLORS.length]}` }), topicText(t).name]));
    });
  }

  function renderTerritories(atlas) {
    const grid = $("terr-grid");
    grid.replaceChildren();
    atlas.topics.forEach((t, g) => {
      const text = topicText(t);
      const btn = el("button", { type: "button" }, [
        el("span", { className: "n", textContent: String(g + 1).padStart(2, "0") }),
        el("h3", { textContent: text.name }),
        el("p", { textContent: text.summary }),
        el("span", { className: "go", textContent: T("terrGo") }),
      ]);
      btn.style.setProperty("--c", COLORS[g % COLORS.length]);
      btn.addEventListener("click", () => askFromElsewhere(T("tellMe")(text.name.toLowerCase())));
      grid.append(el("li", {}, btn));
    });
  }

  function renderConceptButtons(atlas) {
    const list = $("concept-buttons");
    list.replaceChildren();
    const coll = state.lang === "it" ? "it" : "en";
    [...atlas.nodes].sort((a, b) => a.label.localeCompare(b.label, coll)).forEach((n) => {
      const b = el("button", { type: "button", textContent: n.label });
      b.addEventListener("click", () => askFromElsewhere(T("tellMe")(n.label)));
      list.append(el("li", {}, b));
    });
  }

  /* ------------------------------------------------------------ the concept map */
  const MapView = {
    init(atlas) {
      this.nodes = atlas.nodes;
      this.edges = atlas.edges;
      this.canvas = $("map");
      this.ctx = this.canvas.getContext("2d");
      this.tip = $("tip");
      this.hover = null;
      this.lit = new Set();
      this.litAt = 0;
      this.visible = true;
      this.neighbours = this.nodes.map(() => new Set());
      for (const [a, b] of this.edges) { this.neighbours[a].add(b); this.neighbours[b].add(a); }
      this.resize();
      new ResizeObserver(() => this.resize()).observe($("map-wrap"));
      new IntersectionObserver((entries) => {
        this.visible = entries[0].isIntersecting;
        if (this.visible) this.loop();
      }).observe(this.canvas);
      this.canvas.addEventListener("pointermove", (e) => this.onMove(e));
      this.canvas.addEventListener("pointerleave", () => { this.hover = null; this.tip.hidden = true; this.draw(); });
      this.canvas.addEventListener("click", (e) => {
        const n = this.pick(e);
        if (n) askFromElsewhere(T("tellMe")(n.label || n.name), false);
      });
      this.loop();
    },
    resize() {
      const rect = this.canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.w = rect.width; this.h = rect.height;
      this.canvas.width = Math.round(rect.width * dpr);
      this.canvas.height = Math.round(rect.height * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.draw();
    },
    pos(n, t) {
      const pad = 34;
      const drift = reduceMotion ? 0 : 3.2;
      return [pad + n.x * (this.w - 2 * pad) + Math.sin(t * 0.00042 + n.phase) * drift,
              pad + n.y * (this.h - 2 * pad) + Math.cos(t * 0.00037 + n.phase * 1.3) * drift];
    },
    radius(n) { return 2.4 + Math.sqrt(n.w) * 1.15; },
    pick(e) {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left, y = e.clientY - rect.top, t = performance.now();
      let best = null, bestD = Infinity;
      for (const n of this.nodes) {
        const [nx, ny] = this.pos(n, t);
        const d = Math.hypot(nx - x, ny - y);
        if (d < this.radius(n) + 9 && d < bestD) { best = n; bestD = d; }
      }
      return best;
    },
    onMove(e) {
      const n = this.pick(e);
      this.canvas.style.cursor = n ? "pointer" : "default";
      if (n !== this.hover) {
        this.hover = n;
        if (n) {
          this.tip.replaceChildren(el("strong", { textContent: n.label || n.name }),
                                   el("span", { textContent: n.aboutText || n.about || "" }));
          this.tip.hidden = false;
        } else {
          this.tip.hidden = true;
        }
      }
      if (n) {
        const rect = this.canvas.getBoundingClientRect();
        const x = e.clientX - rect.left, y = e.clientY - rect.top;
        const tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
        this.tip.style.left = Math.min(Math.max(8, x + 14), this.w - tw - 8) + "px";
        this.tip.style.top = (y + 16 + th > this.h ? y - th - 12 : y + 16) + "px";
      }
      if (reduceMotion) this.draw();
    },
    light(names) {
      state.litNames = names.slice();  // the 3D map lights the same concepts when it opens
      this.lit = new Set(names.map((s) => state.nodeByName.get(s.toLowerCase())).filter(Boolean).map((n) => n.i));
      this.litAt = performance.now();
      this.draw();
      this.loop();
    },
    loop() {
      if (this.raf || reduceMotion || !this.visible) return;
      const step = (t) => {
        this.raf = null;
        this.draw(t);
        if (this.visible) this.raf = requestAnimationFrame(step);
      };
      this.raf = requestAnimationFrame(step);
    },
    draw(t = performance.now()) {
      const { ctx, nodes, edges } = this;
      if (!ctx || !this.w) return;
      ctx.clearRect(0, 0, this.w, this.h);
      const P = nodes.map((n) => this.pos(n, t));
      const focus = this.hover ? new Set([this.hover.i, ...this.neighbours[this.hover.i]]) : null;
      const lit = this.lit;
      const anyLit = lit.size > 0;

      for (const [a, b] of edges) {
        const hot = (anyLit && (lit.has(a) || lit.has(b))) || (focus && (a === this.hover.i || b === this.hover.i));
        ctx.beginPath();
        ctx.moveTo(P[a][0], P[a][1]);
        ctx.lineTo(P[b][0], P[b][1]);
        if (hot) {
          const g = nodes[lit.has(a) ? a : b].g;
          ctx.strokeStyle = COLORS[g % COLORS.length];
          ctx.globalAlpha = 0.55;
          ctx.lineWidth = 1.3;
          ctx.setLineDash([]);
        } else {
          ctx.strokeStyle = "#22202b";
          ctx.globalAlpha = anyLit || focus ? 0.05 : 0.11;
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 3]);
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);

      const pulse = reduceMotion ? 0.5 : (Math.sin((t - this.litAt) * 0.004) + 1) / 2;
      nodes.forEach((n, i) => {
        const [x, y] = P[i];
        const r = this.radius(n);
        const color = COLORS[n.g % COLORS.length];
        const dim = (anyLit && !lit.has(i) && !(focus && focus.has(i))) || (focus && !focus.has(i) && !lit.has(i));
        if (lit.has(i)) {
          ctx.globalAlpha = 0.18 + 0.14 * pulse;
          ctx.fillStyle = color;
          ctx.beginPath(); ctx.arc(x, y, r + 9 + 5 * pulse, 0, Math.PI * 2); ctx.fill();
        }
        ctx.globalAlpha = dim ? 0.28 : 1;
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = "#fbf8f2"; ctx.lineWidth = 1.4; ctx.stroke();
      });

      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      if (PHONE.matches) return this.drawPhoneLabels(P, lit, focus, anyLit);
      nodes.forEach((n, i) => {
        const show = lit.has(i) || (this.hover && this.hover.i === i) || (!anyLit && !focus && n.w >= 13) || (focus && focus.has(i));
        if (!show) return;
        const [x, y] = P[i];
        const big = lit.has(i) || (this.hover && this.hover.i === i);
        ctx.font = `italic ${big ? 500 : 400} ${big ? 15 : 12.5}px Fraunces, Georgia, serif`;
        ctx.globalAlpha = big ? 1 : 0.82;
        ctx.lineWidth = 4; ctx.strokeStyle = "rgba(251,248,242,.92)"; ctx.lineJoin = "round";
        const ty = y + this.radius(n) + 4;
        const label = n.label || n.name;
        ctx.strokeText(label, x, ty);
        ctx.fillStyle = "#22202b";
        ctx.fillText(label, x, ty);
      });
      ctx.globalAlpha = 1;
    },
    // Phones only: the same labels piled on top of each other in the small map, so draw the
    // important ones first (lit, touched, biggest) and skip any label that would overlap one already drawn.
    drawPhoneLabels(P, lit, focus, anyLit) {
      const { ctx, nodes } = this;
      const hoverI = this.hover ? this.hover.i : -1;
      const order = nodes.map((n, i) => i).filter((i) => lit.has(i) || i === hoverI || (focus && focus.has(i)) || (!anyLit && !focus && nodes[i].w >= 13));
      const rank = (i) => (lit.has(i) || i === hoverI ? 1e6 : 0) + nodes[i].w;
      order.sort((a, b) => rank(b) - rank(a));
      const boxes = [];
      for (const i of order) {
        const n = nodes[i];
        const big = lit.has(i) || i === hoverI;
        const size = big ? 14 : 11.5;
        ctx.font = `italic ${big ? 500 : 400} ${size}px Fraunces, Georgia, serif`;
        const label = n.label || n.name;
        const tw = ctx.measureText(label).width;
        const y = P[i][1];
        const x = Math.min(Math.max(P[i][0], tw / 2 + 4), this.w - tw / 2 - 4);  // keep the whole word inside the map
        const ty = y + this.radius(n) + 3;
        const box = [x - tw / 2 - 3, ty - 1, x + tw / 2 + 3, ty + size + 2];
        if (!big && boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
        boxes.push(box);
        ctx.globalAlpha = big ? 1 : 0.86;
        ctx.lineWidth = 4; ctx.strokeStyle = "rgba(251,248,242,.94)"; ctx.lineJoin = "round";
        ctx.strokeText(label, x, ty);
        ctx.fillStyle = "#22202b";
        ctx.fillText(label, x, ty);
      }
      ctx.globalAlpha = 1;
    },
  };

  /* ------------------------------------------------------------ conversation */
  const thread = $("thread"), form = $("ask-form"), input = $("question"), send = $("send");

  function setStatus(kind, key) {  // key into the language strings, so a language switch re-renders it
    state.status = [kind, key];
    const s = $("status");
    s.classList.remove("online", "offline");
    if (kind) s.classList.add(kind);
    $("status-text").textContent = T(key);
  }

  async function checkHealth() {
    if (!API) { setStatus("offline", "noBackend"); state.online = false; return; }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 7000);
    try {
      const res = await fetch(API + "/health", { signal: ctl.signal, cache: "no-store" });
      state.online = res.ok;
    } catch (_) {
      state.online = false;
    } finally {
      clearTimeout(timer);
    }
    setStatus(state.online ? "online" : "offline", state.online ? "online" : "offline");
  }

  function renderPrompts() {
    const ul = $("prompts");
    ul.replaceChildren();
    for (const p of T("prompts")) {
      const b = el("button", { type: "button", textContent: p });
      b.addEventListener("click", () => ask(p));
      ul.append(el("li", {}, b));
    }
  }

  function paragraphs(container, text) {
    const parts = text.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
    container.replaceChildren(...(parts.length ? parts : [""]).map((p) => el("p", { textContent: p })));
  }

  function nearBottom() { return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80; }
  function scrollDown(force) { if (force || nearBottom()) thread.scrollTop = thread.scrollHeight; }

  function askFromElsewhere(question, scroll = true) {
    if (scroll) $("ask").scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
    ask(question);
  }

  // A small microphone drawn before a question that was spoken rather than typed.
  function micGlyph() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "mic-glyph");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    for (const d of ["M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z", "M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"]) {
      const p = document.createElementNS(ns, "path");
      p.setAttribute("d", d);
      svg.append(p);
    }
    return svg;
  }

  // One question and its (still empty) answer in the thread. Without a question only the answer shows.
  function openTurn(question, opts = {}) {
    $("welcome").hidden = true;
    $("new-conv").hidden = false;
    const answer = el("div", { className: "a writing" });
    answer.setAttribute("aria-live", "polite");
    answer.setAttribute("aria-busy", "true");
    const meta = el("div", { className: "meta" });
    const kids = [];
    if (question) {
      const q = el("p", { className: "q" });
      if (opts.spoken) q.append(micGlyph(), el("span", { className: "visually-hidden", textContent: T("spokenMark") + " " }));
      q.append(question);
      kids.push(q);
    }
    const turn = el("article", { className: opts.spoken ? "turn spoken" : "turn" }, [...kids, answer, meta]);
    thread.append(turn);
    paragraphs(answer, "");
    scrollDown(true);
    if (window.matchMedia("(max-width: 960px)").matches) turn.scrollIntoView({ block: "nearest" });
    return { turn, answer, meta };
  }

  function closeTurn(answer) {
    answer.classList.remove("writing");
    answer.setAttribute("aria-busy", "false");
  }

  // The concept chips under an answer, and the map lighting up; or the "not in the atlas" badge.
  function fillMeta(meta, done) {
    const concepts = done.concepts || [];
    const labels = done.labels || [];
    if (concepts.length) {
      meta.append(el("span", { className: "label", textContent: T("drawnFrom") }));
      const seen = new Set();
      concepts.forEach((name, i) => {
        const node = state.nodeByName.get(name.toLowerCase());
        // the server's label is in the language the question was sent in; the map's label is the page's
        const label = (node && node.label) || labels[i] || name;
        if (seen.has(label.toLowerCase())) return;  // two concepts can share one translation
        seen.add(label.toLowerCase());
        const chip = el("button", { type: "button", className: "chip" }, [
          el("i", { style: `background:${node ? COLORS[node.g % COLORS.length] : "#6e6878"}` }), label]);
        chip.addEventListener("click", () => ask(T("tellMore")(label)));
        meta.append(chip);
      });
      MapView.light(concepts);
      fillArticles(meta, done.articles);
    } else if (done.status === "off_scope" || done.status === "not_covered") {
      meta.append(el("span", { className: "badge", textContent: T("notCovered") }));
      MapView.light([]);
    }
  }

  // "Go deeper": the site's articles on the talk this answer drew on, as buttons that open them.
  // Only plain page names from this site are accepted, so the server can never send a visitor elsewhere.
  function fillArticles(meta, articles) {
    const ok = (Array.isArray(articles) ? articles : [])
      .filter((a) => a && /^[a-z0-9-]+\.html$/.test(String(a.page || "")));
    if (!ok.length) return;
    const row = el("div", { className: "deeper" }, [el("span", { className: "label", textContent: T("goDeeper") })]);
    ok.forEach((a) => {
      const link = el("a", { className: "article-link", href: `${a.page}?lang=${state.lang}` }, [
        el("span", { className: "article-link-kicker", textContent: T("readArticle") }),
        el("span", { className: "article-link-title", textContent: String(a.title || a.page) })]);
      row.append(link);
    });
    meta.append(row);
  }
  async function ask(question) {
    question = question.replace(/\s+/g, " ").trim();
    if (!question || state.busy) return;
    state.busy = true;
    send.disabled = true;
    input.value = "";
    autosize();
    const { answer, meta } = openTurn(question);

    let text = "", done = null, failure = null;
    try {
      if (!API) throw new Error("offline");
      const res = await fetch(API + "/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, conv: state.conv, lang: state.lang }),
      });
      if (!res.ok || !res.body) {
        let info = {};
        try { info = await res.json(); } catch (_) { /* not json */ }
        failure = res.status === 429 ? (info.scope === "site" ? "site-limit" : "limit") : res.status === 503 ? "busy" : "error";
      } else {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done: end } = await reader.read();
          if (end) break;
          buf += decoder.decode(value, { stream: true });
          let cut;
          while ((cut = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, cut);
            buf = buf.slice(cut + 2);
            let name = "message", data = "";
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) name = line.slice(6).trim();
              else if (line.startsWith("data:")) data += line.slice(5).trim();
            }
            let obj = {};
            try { obj = JSON.parse(data || "{}"); } catch (_) { continue; }
            if (name === "meta") state.conv = obj.conv || state.conv;
            else if (name === "delta") { text += obj.t || ""; paragraphs(answer, text); scrollDown(); }
            else if (name === "done") done = obj;
            else if (name === "error") failure = "error";
          }
        }
      }
    } catch (_) {
      failure = "offline";
    }

    closeTurn(answer);
    if (failure && !text) {
      const keys = { offline: "errOffline", busy: "errBusy", limit: "errLimit", "site-limit": "errSite" };
      answer.replaceChildren(el("p", { className: "notice", textContent: T(keys[failure] || "errOther") }));
      if (failure === "offline") { state.online = false; checkHealth(); }
    } else if (done) {
      fillMeta(meta, done);
    }
    scrollDown();
    state.busy = false;
    send.disabled = false;
    if (!window.matchMedia("(pointer: coarse)").matches) input.focus({ preventScroll: true });
  }

  function autosize() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 180) + "px";
  }

  form.addEventListener("submit", (e) => { e.preventDefault(); ask(input.value); });
  input.addEventListener("input", autosize);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); ask(input.value); }
  });
  $("new-conv").addEventListener("click", () => {
    state.conv = null;
    thread.querySelectorAll(".turn").forEach((t) => t.remove());
    $("welcome").hidden = false;
    $("new-conv").hidden = true;
    MapView.light([]);
    input.focus();
  });
  document.querySelectorAll("[data-focus-input]").forEach((a) =>
    a.addEventListener("click", () => setTimeout(() => input.focus({ preventScroll: true }), reduceMotion ? 0 : 450)));

  document.querySelectorAll(".lang button").forEach((b) =>
    b.addEventListener("click", () => { if (b.dataset.lang !== state.lang) applyLang(b.dataset.lang); }));

  /* ------------------------------------------------------------ bridge for voice.js */
  window.AtlasPage = {
    state: {
      get lang() { return state.lang; },
      get conv() { return state.conv; },
      set conv(v) { state.conv = v || null; },
    },
    T,
    reduceMotion,
    ask,
    // for atlas3d.js: ask from the 3D map (scrolls to the conversation), colours and territory names
    askFromElsewhere: (question) => askFromElsewhere(question),
    colors: COLORS,
    topicName: (g) => (state.atlas && state.atlas.topics[g] ? topicText(state.atlas.topics[g]).name : ""),
    litConcepts: () => state.litNames || [],
    checkOnline: checkHealth,
    light: (concepts) => MapView.light(concepts || []),
    onLang: (fn) => { langListeners.push(fn); },
    // A spoken (or any) turn that is filled from outside: append pieces of the answer as they
    // arrive, then finish it with a done-like object {concepts, labels, status} or null.
    addTurn(question, opts = {}) {
      const t = openTurn(String(question || "").replace(/\s+/g, " ").trim(), opts);
      let text = "", open = true;
      return {
        node: t.turn,
        get open() { return open; },
        get text() { return text; },
        append(piece) {
          piece = String(piece || "");
          if (!open || !piece.trim()) return;
          if (text && !/\s$/.test(text) && !/^\s/.test(piece)) text += " ";
          text += piece;
          paragraphs(t.answer, text.trim());
          scrollDown();
        },
        finish(done) {
          if (!open) return;
          open = false;
          closeTurn(t.answer);
          if (done) fillMeta(t.meta, done);
          scrollDown();
        },
      };
    },
  };

  drawContours();
  applyLang(state.lang);
  checkHealth();
  loadAtlas().catch(() => setStatus("offline", "noMap"));
})();
