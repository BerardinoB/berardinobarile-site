/* Inner Atlas: talking with the atlas out loud.
   Sends the microphone to the voice server (20 ms frames of 24 kHz mono 16-bit PCM),
   plays the voice that comes back, and writes the conversation into the same thread as
   typed questions. The audio side follows kiro-voice's voice.js. Loaded after app.js. */
(() => {
  "use strict";

  const CFG = window.ATLAS_CONFIG || {};
  const BASE = String(CFG.VOICE_URL || "").replace(/\/$/, "");
  const page = window.AtlasPage;
  const $ = (id) => document.getElementById(id);
  if (!BASE || !page) return;  // no voice configured: every voice control stays hidden

  const T = page.T;
  const reduceMotion = page.reduceMotion;
  const ui = {
    btn: $("voice-btn"), cta: $("voice-cta"), form: $("ask-form"), note: $("voice-note"),
    panel: $("voice-panel"), ring: $("voice-ring"), status: $("voice-status"), timer: $("voice-timer"),
    notice: $("voice-notice"), controls: $("voice-controls"), mute: $("voice-mute"),
    stop: $("voice-stop"), end: $("voice-end"), close: $("voice-close"),
  };

  // The voice is played this many dB louder through a limiter, so it stays audible on a
  // phone that lowers what a page plays while its microphone is open.
  const BOOST_DB = 8;
  // The browser does not even out the mic's volume (the server compares near and far voices).
  const AUTO_GAIN = false;
  // 'element': the voice plays through a hidden <audio> element fed by the audio graph, the
  // way a call plays the other side (an iPhone turns page sound down otherwise). ?out=webaudio
  // on the link plays straight to the speakers instead.
  const OUT = (/[?&]out=(element|webaudio)(?:&|$)/.exec(location.search) || [0, "element"])[1];
  const LEAD_STEP = 0.1;

  let available = null;          // what /health said: null = not known yet
  let live = false;              // a voice conversation is running (from the click to the end)
  let ended = false;             // the conversation is over or being closed
  let finished = true;           // the end has been shown
  let phase = "idle";            // connecting, reconnecting, starting, ready, ended, error
  let muted = false;
  let retry = 0, wsUrl = "", ws = null, quitTimer = null;
  let ctx = null, stream = null, micNode = null, wakeLock = null;
  let voiceEl = null, lastNode = null, voiceOut = null, outReport = "webaudio", micReport = null;
  let outTap = null, micTap = null, tapBuf = null, raf = null, tick = null;
  let playHead = 0, playing = [], lastPiece = 0;
  let LEAD = 0.12, LEAD_MAX = 0.3;
  let maxSeconds = 1800, deadline = 0;
  // The time limit: a written warning 5 minutes and 1 minute before the end, and a
  // message saying the time ran out when the server ends the conversation for it.
  let warned5 = false, warned1 = false, timeUp = false, byVisitor = false;
  let cur = null;                // the turn the voice is answering in
  let linesShown = 0;            // you/voice lines written in this conversation
  let noticeKey = null;          // the notice, when it is one of our own strings

  /* ------------------------------------------------------------ the page's controls */
  ui.btn.hidden = false;
  ui.cta.hidden = false;
  ui.form.classList.add("has-voice");

  function renderButtons() {
    const off = available === false && !live;
    ui.btn.disabled = off;
    ui.cta.disabled = off;
    ui.note.hidden = !off;
    ui.btn.setAttribute("aria-pressed", String(live));
  }

  function statusKey() {
    switch (phase) {
      case "connecting": return "voiceConnecting";
      case "reconnecting": return "voiceReconnecting";
      case "starting": return "voiceStarting";
      case "ready": return speaking() ? "voiceSpeaking" : muted ? "voiceMicOff" : "voiceListening";
      case "ended": return "voiceEnded";
      case "error": return "voiceError";
      default: return "";
    }
  }

  function renderStatus(force) {
    const key = statusKey();
    ui.panel.dataset.phase = phase;
    if (!force && ui.status.dataset.key === key) return;
    ui.status.dataset.key = key;
    ui.status.textContent = key ? T(key) : "";
  }

  function renderTimer(force) {
    if (!deadline || !live) { ui.timer.hidden = true; ui.timer.dataset.m = ""; return; }
    const left = (deadline - performance.now()) / 1000;
    if (!ended && left <= 60 && !warned1) { warned1 = warned5 = true; showNotice("voiceWarn1"); }
    else if (!ended && left <= 300 && left > 60 && !warned5) { warned5 = true; showNotice("voiceWarn5"); }
    const m = Math.max(0, Math.ceil(left / 60));
    if (!force && ui.timer.dataset.m === String(m)) return;
    ui.timer.dataset.m = String(m);
    ui.timer.textContent = T("voiceLeft")(m);
    ui.timer.hidden = false;
  }

  function renderMute() { ui.mute.setAttribute("aria-pressed", String(muted)); renderStatus(); }

  function showNotice(key, text) {
    noticeKey = key || null;
    const msg = key ? T(key) : String(text || "");
    ui.notice.textContent = msg;
    ui.notice.hidden = !msg;
  }

  function setPhase(p) { phase = p; renderStatus(); }

  page.onLang(() => { renderStatus(true); renderTimer(true); if (noticeKey) showNotice(noticeKey); });

  /* ------------------------------------------------------------ is the voice there */
  async function checkVoice() {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 7000);
    let ok = false;
    try {
      const res = await fetch(BASE + "/health", { signal: ctl.signal, cache: "no-store" });
      if (res.ok) {
        const info = await res.json().catch(() => ({}));
        ok = !!(info && info.ok && info.voice);
      }
    } catch (_) {
      ok = false;
    } finally {
      clearTimeout(timer);
    }
    available = ok;
    renderButtons();
  }

  /* ------------------------------------------------------------ playing the voice */
  function speaking() { return !!ctx && playHead > ctx.currentTime + 0.01; }

  function play(buffer) {
    if (!ctx || ended) return;
    const pcm = new Int16Array(buffer);
    if (!pcm.length) return;
    const audio = ctx.createBuffer(1, pcm.length, 24000);
    const data = audio.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) data[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = audio;
    src.connect(voiceOut || ctx.destination);
    if (outTap) src.connect(outTap);
    const now = ctx.currentTime;
    if (playHead < now + 0.02) {
      // Ran dry. In the middle of an answer (a piece came less than a second ago) that was an
      // audible drop-out: keep more queued from now on.
      if (playHead > 0 && now - lastPiece < 1.0 && LEAD < LEAD_MAX) {
        LEAD = Math.min(LEAD_MAX, LEAD + LEAD_STEP);
      }
      playHead = now + LEAD;
    }
    lastPiece = now;
    src.start(playHead);
    playHead += audio.duration;
    playing.push(src);
    src.onended = () => {
      const k = playing.indexOf(src);
      if (k >= 0) playing.splice(k, 1);
    };
  }

  function flush() {
    playing.forEach((src) => { try { src.stop(); } catch (_) { /* already done */ } });
    playing = [];
    playHead = 0;
    renderStatus();
  }

  // The graph ends in a stream that a hidden <audio> element plays. Runs inside the click, so
  // the browser lets the element play. Returns the node the voice ends in, or null.
  function elementOutput() {
    if (!ctx.createMediaStreamDestination) { outReport = "webaudio (no stream output)"; return null; }
    try {
      const dest = ctx.createMediaStreamDestination();
      const audioEl = document.createElement("audio");
      audioEl.setAttribute("playsinline", "");
      audioEl.playsInline = true;
      audioEl.autoplay = true;
      audioEl.hidden = true;
      audioEl.srcObject = dest.stream;
      document.body.appendChild(audioEl);
      voiceEl = audioEl;
      outReport = "element";
      const p = audioEl.play();
      if (p && typeof p.catch === "function") p.catch((e) => fallBack("play " + ((e && e.name) || e)));
      return dest;
    } catch (e) {
      voiceEl = null;
      outReport = "webaudio (element failed: " + ((e && e.name) || e) + ")";
      return null;
    }
  }

  // The element refused to play: the voice goes straight to the speakers.
  function fallBack(why) {
    if (!voiceEl || !ctx) return;
    try { voiceEl.pause(); voiceEl.srcObject = null; voiceEl.remove(); } catch (_) { /* ignore */ }
    voiceEl = null;
    if (lastNode) {
      try { lastNode.disconnect(); } catch (_) { /* ignore */ }
      lastNode.connect(ctx.destination);
    }
    outReport = "webaudio (element failed: " + why + ")";
    if (ws && ws.readyState === 1) send({ type: "diag", event: "out", err: outReport });
    else if (micReport) micReport = micReport.replace(/ out:.*$/, " out:" + outReport);
  }

  function buildOutput() {
    voiceOut = null;
    lastNode = null;
    outReport = "webaudio";
    let speakers = ctx.destination;
    if (OUT === "element") speakers = elementOutput() || ctx.destination;
    if (BOOST_DB > 0) {
      try {
        const boost = ctx.createGain();
        boost.gain.value = Math.pow(10, BOOST_DB / 20);
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -6;     // dB: everything louder is held back ...
        limiter.knee.value = 0;
        limiter.ratio.value = 20;         // ... hard, like a limiter
        limiter.attack.value = 0.003;
        limiter.release.value = 0.25;
        boost.connect(limiter);
        limiter.connect(speakers);
        voiceOut = boost;
        if (voiceEl) lastNode = limiter;
      } catch (_) { voiceOut = null; }    // an old browser: played without the boost
    }
    if (!voiceOut && voiceEl) {
      voiceOut = ctx.createGain();        // gain 1: one step that can be moved on a fallback
      voiceOut.connect(speakers);
      lastNode = voiceOut;
    }
    // The ring's ear on the voice: every piece also goes here, into a silent step.
    if (!reduceMotion) {
      try {
        outTap = ctx.createAnalyser();
        outTap.fftSize = 512;
        const quiet = ctx.createGain();
        quiet.gain.value = 0;
        outTap.connect(quiet);
        quiet.connect(ctx.destination);
      } catch (_) { outTap = null; }
    }
  }

  /* ------------------------------------------------------------ the ring that moves with the voice */
  function level(an) {
    if (!an) return 0;
    if (!tapBuf || tapBuf.length !== an.fftSize) tapBuf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(tapBuf);
    let sum = 0;
    for (let i = 0; i < tapBuf.length; i++) sum += tapBuf[i] * tapBuf[i];
    return Math.min(1, Math.sqrt(sum / tapBuf.length) * 5);
  }

  let shown = 0.3;
  function animate() {
    raf = null;
    if (!live) return;
    const out = level(outTap);
    const mic = muted ? 0 : level(micTap);
    const target = Math.max(out, mic * 0.8);
    shown += (target - shown) * (target > shown ? 0.35 : 0.08);
    ui.ring.style.setProperty("--lvl", shown.toFixed(3));
    ui.ring.classList.toggle("you", mic * 0.8 > out && mic > 0.08);
    raf = requestAnimationFrame(animate);
  }

  function resetRing() {
    if (raf) cancelAnimationFrame(raf);
    raf = null;
    shown = 0.3;
    ui.ring.style.removeProperty("--lvl");
    ui.ring.classList.remove("you");
  }

  /* ------------------------------------------------------------ the connection */
  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function randomId() {
    const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const bytes = new Uint8Array(16);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    let id = "";
    for (const b of bytes) id += chars[b % chars.length];
    return id;
  }

  function connect() {
    setPhase(retry ? "reconnecting" : "connecting");
    let sock;
    try { sock = new WebSocket(wsUrl); } catch (_) { end("voiceErrOther", null, true); return; }
    ws = sock;
    sock.binaryType = "arraybuffer";
    sock.onopen = () => {
      if (ws !== sock) return;
      retry = 0;
      if (!deadline) { deadline = performance.now() + maxSeconds * 1000; renderTimer(true); }
      if (muted) send({ type: "mute", on: true });
      if (micReport) { send({ type: "diag", event: "mic", track: micReport }); micReport = null; }
    };
    sock.onmessage = (ev) => {
      if (ws !== sock) return;
      if (typeof ev.data !== "string") { play(ev.data); return; }
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg && typeof msg === "object") handle(msg);
    };
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      ws = null;
      if (ev.code === 4000) { end("voiceElsewhere"); return; }
      if (ev.code === 4001 || ended) { end(); return; }
      retry += 1;
      if (retry > 8) { end("voiceErrLost", null, true); return; }
      setPhase("reconnecting");
      setTimeout(() => { if (live && !ended) connect(); }, Math.min(8000, 500 * Math.pow(2, retry - 1)));
    };
  }

  function handle(msg) {
    switch (msg.type) {
      case "state":
        // The server says how much voice to keep queued.
        if (typeof msg.lead === "number" && msg.lead >= 0 && msg.lead <= 2) {
          LEAD = msg.lead;
          LEAD_MAX = Math.max(msg.lead, typeof msg.lead_max === "number" ? msg.lead_max : msg.lead);
        }
        if (typeof msg.muted === "boolean") { muted = msg.muted; renderMute(); }
        if (msg.phase) onPhase(msg.phase);
        break;
      case "status": onPhase(msg.phase); break;
      case "line": onLine(msg.who, msg.text); break;
      case "history":
        if (linesShown) break;  // already on the page
        (Array.isArray(msg.lines) ? msg.lines : []).forEach((l) => l && onLine(l.who, l.text));
        break;
      case "atlas": onAtlas(msg); break;
      case "conv": if (msg.conv) page.state.conv = String(msg.conv); break;
      case "flush": flush(); break;
      case "time_up": timeUp = true; break;   // the server ends it next: the time ran out
      case "error": end(null, msg.text || "", true); break;
      default: break;
    }
  }

  function onPhase(p) {
    if (p === "ready") setPhase("ready");
    else if (p === "starting") setPhase("starting");
    else if (p === "ended") { ended = true; end(); }
  }

  // 'you' opens a turn like a typed question; 'voice' pieces fill its answer until the next
  // 'you' or the 'atlas' summary. 'kiro' and 'sys' are the server's own notes: never shown.
  function onLine(who, text) {
    text = String(text == null ? "" : text);
    if (!text.trim()) return;
    if (who === "you") {
      const q = cur && cur.open && !String(cur.text || "").trim() && cur.node && cur.node.querySelector(".q");
      if (q) {
        // They carried on before any answer was said: the server asks both parts as one
        // question, so they stay one turn here too.
        q.append(" " + text);
        pendingDone = null;
        if (finishTimer) { clearTimeout(finishTimer); finishTimer = null; }
        linesShown += 1;
        return;
      }
      finishCur();
      cur = page.addTurn(text, { spoken: true });
      linesShown += 1;
    } else if (who === "voice") {
      if (!cur || !cur.open) cur = page.addTurn("", { spoken: true });
      cur.append(text);
      linesShown += 1;
      if (pendingDone) scheduleFinish();
    }
  }

  // The 'atlas' summary comes as soon as the Atlas has written its answer, while the voice
  // is still saying it sentence by sentence: the map lights up at once, and the turn is
  // closed (chips under it) once the voice has said the rest, or when the next question comes.
  let pendingDone = null, finishTimer = null;

  function scheduleFinish() {
    if (finishTimer) clearTimeout(finishTimer);
    finishTimer = setTimeout(() => {
      finishTimer = null;
      if (speaking()) { scheduleFinish(); return; }
      finishCur();
    }, 1500);
  }

  function finishCur() {
    if (finishTimer) { clearTimeout(finishTimer); finishTimer = null; }
    if (cur) cur.finish(pendingDone ? pendingDone.done : null);
    pendingDone = null;
    cur = null;
  }

  function onAtlas(msg) {
    const concepts = (Array.isArray(msg.concepts) ? msg.concepts : []).map(String);
    const labels = (Array.isArray(msg.labels) ? msg.labels : []).map(String);
    const status = String(msg.status || "");
    const done = status === "social" ? null : { concepts, labels, status };
    if (concepts.length && status !== "social") page.light(concepts);
    if (cur) {
      pendingDone = { done };
      scheduleFinish();
    }
  }

  /* ------------------------------------------------------------ the microphone */
  function stopMic() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    if (micNode) { try { micNode.port.onmessage = null; micNode.disconnect(); } catch (_) { /* ignore */ } }
    micNode = null;
    micTap = null;
  }

  function keepAwake() {
    if (!("wakeLock" in navigator) || !live || wakeLock) return;
    navigator.wakeLock.request("screen").then((lock) => {
      if (!live) { lock.release().catch(() => {}); return; }
      wakeLock = lock;
      lock.addEventListener("release", () => { if (wakeLock === lock) wakeLock = null; });
    }).catch(() => { /* not allowed: the screen may dim */ });
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !live) return;
    keepAwake();
    if (ctx && ctx.state !== "running") ctx.resume().catch(() => {});
    if (voiceEl && voiceEl.paused) {
      const p = voiceEl.play();
      if (p && typeof p.catch === "function") p.catch((e) => fallBack("replay " + ((e && e.name) || e)));
    }
  });

  /* ------------------------------------------------------------ start and end */
  function openPanel() {
    ui.panel.hidden = false;
    ui.controls.hidden = false;
    ui.close.hidden = true;
    showNotice(null, "");
    muted = false;
    renderMute();
  }

  // Must run inside the click: the audio context and the <audio> element are made here.
  async function start() {
    if (live) return;
    live = true; ended = false; finished = false;
    openPanel();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.AudioWorkletNode) {
      end("voiceErrNoMic", null, true);
      return;
    }
    retry = 0; deadline = 0;
    warned5 = warned1 = timeUp = byVisitor = false;
    linesShown = 0; cur = null; LEAD = 0.12; LEAD_MAX = 0.3; playHead = 0; playing = [];
    setPhase("connecting");
    renderButtons();
    renderTimer();

    const Ctx = window.AudioContext || window.webkitAudioContext;
    try { ctx = new Ctx(); } catch (_) { end("voiceErrNoMic", null, true); return; }
    buildOutput();
    ctx.resume().catch(() => {});
    keepAwake();

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: AUTO_GAIN, channelCount: 1 },
      });
    } catch (err) {
      const denied = err && (err.name === "NotAllowedError" || err.name === "SecurityError");
      end(denied ? "voiceErrDenied" : "voiceErrNoMic", null, true);
      return;
    }
    if (!live || ended) { stopMic(); return; }
    try {
      const st = stream.getAudioTracks()[0].getSettings() || {};
      micReport = "asked agc:" + AUTO_GAIN + " got agc:" + st.autoGainControl +
        " ns:" + st.noiseSuppression + " ec:" + st.echoCancellation +
        " rate:" + st.sampleRate + " boost:" + (BOOST_DB > 0 && voiceOut !== lastNode ? BOOST_DB : 0) +
        " out:" + outReport;
    } catch (_) { micReport = "asked agc:" + AUTO_GAIN + " settings unknown out:" + outReport; }

    try {
      await ctx.audioWorklet.addModule(new URL("mic-worklet.js", document.baseURI).href);
      if (!live || ended) { stopMic(); return; }
      const source = ctx.createMediaStreamSource(stream);
      micNode = new AudioWorkletNode(ctx, "mic-24k");
      const sink = ctx.createGain();
      sink.gain.value = 0;          // keeps the node running without playing the mic
      source.connect(micNode);
      micNode.connect(sink);
      if (!reduceMotion) {
        try {
          micTap = ctx.createAnalyser();
          micTap.fftSize = 512;
          source.connect(micTap);
          micTap.connect(sink);
        } catch (_) { micTap = null; }
      }
      sink.connect(ctx.destination);
      const zeros = new Int16Array(480).buffer;
      micNode.port.onmessage = (ev) => {
        if (ws && ws.readyState === 1) ws.send(muted ? zeros : ev.data);
      };
    } catch (_) {
      end("voiceErrNoMic", null, true);
      return;
    }

    // Ask the server for a line, in the page's language; the text chat's conversation goes along.
    let res = null, info = {};
    try {
      res = await fetch(BASE + "/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lang: page.state.lang, conv: page.state.conv }),
      });
      info = await res.json().catch(() => ({}));
    } catch (_) {
      if (live && !ended) end("voiceErrOther", null, true);
      return;
    }
    if (!live || ended) return;
    if (!res.ok || !info || typeof info.ws !== "string" || !/^wss?:\/\//.test(info.ws)) {
      const key = res.status === 429 ? (info && info.scope === "site" ? "voiceErrSite" : "voiceErrLimit")
        : res.status === 503 ? "voiceErrBusy" : "voiceErrOther";
      end(key, null, true);
      return;
    }
    maxSeconds = Number(info.max_seconds) > 0 ? Number(info.max_seconds) : 1800;
    wsUrl = info.ws + (info.ws.indexOf("?") >= 0 ? "&" : "?") + "load=" + randomId();
    if (!reduceMotion) raf = requestAnimationFrame(animate);
    tick = setInterval(() => { renderStatus(); renderTimer(); }, 250);
    connect();
  }

  // Show the end (a notice key, or the server's own text) and let everything go.
  function end(key, text, isError) {
    ended = true;
    if (finished) return;
    finished = true;
    // Ended by the server at the time limit (its message, or the page's own clock says
    // the time is up; the server's clock starts a moment earlier than the page's)
    if (!key && !text && !isError && !byVisitor &&
        (timeUp || (deadline && deadline - performance.now() < 20000))) key = "voiceTimeUp";
    if (quitTimer) { clearTimeout(quitTimer); quitTimer = null; }
    if (key || text) showNotice(key, text);
    live = false;
    setPhase(isError ? "error" : "ended");
    finishCur();
    flush();
    stopMic();
    resetRing();
    if (tick) { clearInterval(tick); tick = null; }
    if (voiceEl) {
      try { voiceEl.pause(); voiceEl.srcObject = null; voiceEl.remove(); } catch (_) { /* ignore */ }
      voiceEl = null;
    }
    if (wakeLock) { try { wakeLock.release(); } catch (_) { /* ignore */ } wakeLock = null; }
    if (ws) {
      const sock = ws;
      ws = null;
      try { sock.close(1000); } catch (_) { /* ignore */ }
    }
    if (ctx) {
      const old = ctx;
      ctx = null;
      try { old.close().catch(() => {}); } catch (_) { /* ignore */ }
    }
    outTap = null; voiceOut = null; lastNode = null;
    deadline = 0;
    renderTimer();
    ui.controls.hidden = true;
    ui.close.hidden = false;
    renderButtons();
  }

  // The visitor ends it: tell the server, which closes the socket with 4001; close it anyway
  // if that does not happen soon.
  function endByVisitor() {
    if (!live) return;
    byVisitor = true;
    if (ws && ws.readyState === 1) {
      send({ type: "quit" });
      ended = true;
      quitTimer = setTimeout(() => end(), 1500);
    } else {
      end();
    }
  }

  /* ------------------------------------------------------------ buttons */
  ui.btn.addEventListener("click", () => { if (live) endByVisitor(); else start(); });
  ui.cta.addEventListener("click", () => {
    $("ask").scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
    if (!live) start();
    ui.btn.focus({ preventScroll: true });
  });
  ui.mute.addEventListener("click", () => {
    muted = !muted;
    renderMute();
    send({ type: "mute", on: muted });
  });
  ui.stop.addEventListener("click", () => { flush(); send({ type: "key", key: "" }); });
  ui.end.addEventListener("click", endByVisitor);
  ui.close.addEventListener("click", () => {
    if (live) return;
    ui.panel.hidden = true;
    showNotice(null, "");
    ui.btn.focus({ preventScroll: true });
  });
  // A new conversation clears the thread: the next spoken line starts a fresh turn.
  $("new-conv").addEventListener("click", () => { pendingDone = null; finishCur(); });

  renderButtons();
  checkVoice();
})();
