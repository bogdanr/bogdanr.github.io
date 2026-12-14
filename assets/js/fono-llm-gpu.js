/*
 * Figures for the post "Making local LLM fast, part 2: the GPU".
 * Vanilla JS + SVG, no dependencies. Every figure starts when it scrolls into
 * view, pauses when it scrolls out, has a separate narrow layout for phones
 * and shows a still frame when the reader prefers reduced motion.
 *
 *   #flg-token    Fig. 1  one token, start to finish (RAM, CPU, queue, GPU, experts)
 *   #flg-kernel   Fig. 2  a matrix-vector kernel, and the codebook copy it does for IQ2
 *   #flg-clues    Fig. 3  what was running in the background vs tokens/s
 *   #flg-race     Fig. 4  the same sentence on two chips: every core idle vs one busy
 *   #flg-energy   Fig. 5  power x time = energy, sleeping vs spinning
 *   #flg-results  Fig. 6  the four builds
 *
 * Numbers come from measurements on an i7-1255U (Iris Xe) with Qwen4-35B-A3B,
 * except where a caption says "illustrative".
 */
(function () {
  "use strict";

  var reduceMotion =
    window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var NS = "http://www.w3.org/2000/svg";
  var uid = 0;

  /* ---------------- helpers ---------------- */
  function el(tag, cls, txt) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt != null) n.textContent = txt;
    return n;
  }
  function svg(tag, attrs, parent) {
    var n = document.createElementNS(NS, tag);
    if (attrs) for (var k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  function label(parent, x, y, str, cls, anchor) {
    var t = svg("text", { x: x, y: y }, parent);
    if (cls) t.setAttribute("class", cls);
    if (anchor) t.setAttribute("text-anchor", anchor);
    t.textContent = str;
    return t;
  }
  function cls(n, name, on) {
    var c = n.getAttribute("class") || "";
    var has = (" " + c + " ").indexOf(" " + name + " ") >= 0;
    if (on && !has) n.setAttribute("class", (c + " " + name).trim());
    else if (!on && has) n.setAttribute("class", (" " + c + " ").replace(" " + name + " ", " ").trim());
  }
  function button(txt, extra) {
    var b = el("button", "flg-btn" + (extra ? " " + extra : ""), txt);
    b.type = "button";
    return b;
  }
  function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }
  function fmt(x, d) { return x.toFixed(d == null ? 1 : d); }
  function easeOut(t) { return 1 - Math.pow(1 - t, 3); }
  function rng(seed) {
    var s = (seed >>> 0) || 1;
    return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  }
  function placard(root, fig, title, caption) {
    var h = el("div", "flg-placard");
    var t = el("div", "flg-title");
    t.appendChild(el("span", "flg-fig", "Fig. " + fig));
    t.appendChild(document.createTextNode(title));
    h.appendChild(t);
    if (caption) h.appendChild(el("p", "flg-cap", caption));
    root.appendChild(h);
  }
  function svgRoot(parent, w, h, extra) {
    return svg("svg", { viewBox: "0 0 " + w + " " + h, "class": "flg-svg" + (extra ? " " + extra : ""),
      role: "img" }, parent);
  }
  function hatch(defs, color, bg) {
    var id = "flg-hatch-" + (++uid);
    var p = svg("pattern", { id: id, width: 6, height: 6, patternUnits: "userSpaceOnUse",
      patternTransform: "rotate(45)" }, defs);
    svg("rect", { width: 6, height: 6, fill: bg }, p);
    svg("line", { x1: 0, y1: 0, x2: 0, y2: 6, stroke: color, "stroke-width": 2.2 }, p);
    return "url(#" + id + ")";
  }
  function arrow(g, x1, y1, x2, y2) {
    svg("line", { x1: x1, y1: y1, x2: x2, y2: y2, "class": "flg-arrow" }, g);
    var a = Math.atan2(y2 - y1, x2 - x1), s = 5;
    var p = [x2, y2, x2 - s * Math.cos(a - 0.5), y2 - s * Math.sin(a - 0.5), x2 - s * Math.cos(a + 0.5), y2 - s * Math.sin(a + 0.5)];
    svg("polygon", { points: p.join(" "), "class": "flg-arrowhead" }, g);
  }

  // requestAnimationFrame loop with dt in ms
  function ticker(fn) {
    var on = false, last = null, raf = null;
    function frame(now) {
      if (!on) return;
      var dt = last == null ? 0 : Math.min(64, now - last);
      last = now;
      fn(dt);
      if (on) raf = requestAnimationFrame(frame);
    }
    return {
      start: function () { if (on || reduceMotion) return; on = true; last = null; raf = requestAnimationFrame(frame); },
      stop: function () { on = false; if (raf) cancelAnimationFrame(raf); },
      running: function () { return on; }
    };
  }
  // play while visible, unless the reader paused it
  function whileVisible(node, tk, state) {
    if (!("IntersectionObserver" in window)) { tk.start(); return function () {}; }
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) {
        if (e.isIntersecting) { if (!state.paused) tk.start(); }
        else tk.stop();
      });
    }, { threshold: 0.15 });
    io.observe(node);
    return function () { io.disconnect(); };
  }
  // build once per layout (wide or narrow), rebuild when the layout changes
  function mount(root, build) {
    var narrow = null, inst = null, to = null;
    function make() {
      var nw = root.clientWidth < 600;
      if (nw === narrow) return;
      narrow = nw;
      if (inst && inst.destroy) inst.destroy();
      root.textContent = "";
      inst = build(root, narrow) || null;
    }
    make();
    window.addEventListener("resize", function () { clearTimeout(to); to = setTimeout(make, 200); });
  }

  /* =====================================================================
   * Fig. 1  One token, start to finish
   * ===================================================================== */
  var WORDS = ["Hey", " Ana", ",", " are", " you", " up", " for", " ramen", " on", " Friday", "?",
    " That", " place", " near", " the", " park", ",", " around", " 7", ".", " Don\u2019t", " bring", " Sam", ".",
    " I", " don\u2019t", " trust", " him", "."];
  // Illustrative top candidates for each next word (not real model scores). The first one is the word picked.
  var CANDS = [null,
    [[" Ana", 18], [" there", 16], [",", 12], [" guys", 9]],
    [[",", 64], ["!", 15], [" how", 4], [" are", 3]],
    [[" are", 22], [" do", 14], [" how", 11], [" I", 9]],
    [[" you", 88], [" we", 6], [" there", 1], [" your", 1]],
    [[" up", 34], [" free", 28], [" around", 9], [" busy", 7]],
    [[" for", 91], [" to", 5], [" late", 1], [" this", 1]],
    [[" ramen", 21], [" dinner", 19], [" lunch", 11], [" drinks", 8]],
    [[" on", 47], [" tonight", 15], [" this", 9], ["?", 7]],
    [[" Friday", 19], [" Saturday", 16], [" Thursday", 13], [" Sunday", 11]],
    [["?", 71], [" night", 14], [" evening", 5], [" after", 2]],
    [[" That", 24], [" I", 21], [" There", 11], [" We", 8]],
    [[" place", 31], [" new", 22], [" ramen", 9], [" spot", 8]],
    [[" near", 36], [" by", 14], [" on", 11], [" you", 9]],
    [[" the", 62], [" your", 17], [" my", 8], [" our", 2]],
    [[" park", 24], [" office", 18], [" station", 15], [" river", 6]],
    [[",", 48], [".", 19], ["?", 6], [" at", 5]],
    [[" around", 29], [" at", 26], [" maybe", 11], [" say", 7]],
    [[" 7", 33], [" 8", 24], [" 7:30", 11], [" six", 6]],
    [[".", 44], ["?", 18], [" pm", 14], ["ish", 9]],
    [[" Don\u2019t", 17], [" Let", 15], [" I", 12], [" Bring", 4]],
    [[" bring", 38], [" be", 21], [" tell", 17], [" forget", 9]],
    [[" Sam", 14], [" anything", 12], [" your", 9], [" cash", 5]],
    [[".", 58], [" though", 9], [",", 8], [" this", 4]],
    [[" I", 29], [" He", 24], [" Long", 6], [" Just", 5]],
    [[" don\u2019t", 31], [" can\u2019t", 14], [" still", 8], ["\u2019ll", 6]],
    [[" trust", 22], [" like", 19], [" want", 17], [" think", 8]],
    [[" him", 81], [" that", 4], [" his", 3], [" Sam", 2]],
    [[".", 63], [" anymore", 11], [" with", 6], ["!", 5]]
  ];
  var N_EXP = 224, N_PICK = 8, N_LAYERS = 40;
  // popularity order of experts, scattered over the grid once
  var EXPERT_ORDER = (function () {
    var o = [], r = rng(3), i;
    for (i = 0; i < N_EXP; i++) o.push(i);
    for (i = N_EXP - 1; i > 0; i--) { var j = Math.floor(r() * (i + 1)), t = o[i]; o[i] = o[j]; o[j] = t; }
    return o;
  })();
  function pickExperts(seed) {
    var r = rng(seed * 7919 + 17), out = [];
    while (out.length < N_PICK) {
      var k = EXPERT_ORDER[Math.floor(Math.pow(r(), 1.4) * N_EXP)];
      if (out.indexOf(k) < 0) out.push(k);
    }
    return out;
  }

  function buildToken(root, narrow) {
    // model time in ms for one token at 8.8 tokens/s, as measured with upstream llama.cpp
    var T = 1000 / 8.8, BUILD = 7.5, G0 = 0.5, G1 = T - 2, HEAD = 10;
    var L_END = G1 - HEAD, LAYER = (L_END - G0) / N_LAYERS, BATCH = (G1 - G0) / 24;
    var SLOW = 40;

    placard(root, 1, "One token, start to finish",
      "Qwen4-35B-A3B on a laptop with an i7-1255U, 40 times slower than real time. Each word of the sentence " +
      "is one pass through all 40 layers of the model.");

    var sentence = el("div", "flg-sentence");
    var done = el("span", "flg-sentence-done");
    var next = el("span", "flg-sentence-next");
    var caret = el("span", "flg-caret");
    sentence.appendChild(done); sentence.appendChild(next); sentence.appendChild(caret);
    root.appendChild(sentence);
    var status = el("p", "flg-status");
    root.appendChild(status);

    var W = narrow ? 360 : 760, H = narrow ? 640 : 372;
    var L = narrow ? {
      ram: { x: 10, y: 24, w: 340, h: 60, orient: "h" },
      chip: { x: 10, y: 100, w: 340, h: 336 },
      gpu: { x: 22, y: 112, w: 316, h: 176 },
      cpu: { x: 22, y: 300, w: 180, h: 112 },
      queue: { x: 212, y: 300, w: 126, h: 112 },
      bus: [[172, 86, 172, 112], [180, 86, 180, 112], [188, 86, 188, 112]],
      cpuToQueue: [202, 356, 211, 356], queueToGpu: [275, 299, 275, 290],
      chipLabel: [24, 428],
      panel: { x: 10, y: 456, w: 340, h: 176, cols: 28 }
    } : {
      ram: { x: 12, y: 16, w: 150, h: 340, orient: "v" },
      chip: { x: 196, y: 10, w: 364, h: 352 },
      cpu: { x: 212, y: 40, w: 198, h: 118 },
      queue: { x: 422, y: 40, w: 124, h: 118 },
      gpu: { x: 212, y: 172, w: 334, h: 168 },
      bus: [[163, 248, 211, 248], [163, 256, 211, 256], [163, 264, 211, 264]],
      cpuToQueue: [410, 99, 421, 99], queueToGpu: [484, 159, 484, 171],
      chipLabel: [212, 28],
      panel: { x: 580, y: 16, w: 170, h: 340, cols: 14 }
    };

    var s = svgRoot(root, W, H, "flg-token-svg");
    var defs = svg("defs", null, s);
    var waitFill = hatch(defs, "#e3e6ec", "#f4f5f8");

    /* --- RAM with the model's 40 layers + output head --- */
    var R = L.ram, gRam = svg("g", null, s);
    svg("rect", { x: R.x, y: R.y, width: R.w, height: R.h, rx: 10, "class": "r-ram" }, gRam);
    var bars = [], ticks = [], A_FRAC = 0.3;
    var bx0, by0, bLen, bThick, pitch;
    if (R.orient === "v") {
      label(gRam, R.x + 12, R.y + 20, "RAM", "t-title");
      label(gRam, R.x + 12, R.y + 34, "model weights, 10.2 GB", "t-small");
      bx0 = R.x + 12; by0 = R.y + 46; bLen = R.w - 24;
      pitch = (R.h - 46 - 34) / 41; bThick = pitch - 1.6;
    } else {
      label(gRam, R.x, R.y - 8, "RAM · model weights, 10.2 GB", "t-title");
      bx0 = R.x + 8; by0 = R.y + 8; bLen = R.h - 16;
      pitch = (R.w - 16) / 41; bThick = pitch - 1.6;
    }
    function ramRect(i, from, len, c) {
      if (R.orient === "v") return svg("rect", { x: bx0 + from * bLen, y: by0 + i * pitch, width: len * bLen, height: bThick, rx: 1.2, "class": c }, gRam);
      return svg("rect", { x: bx0 + i * pitch, y: by0 + (1 - from - len) * bLen, width: bThick, height: len * bLen, rx: 1.2, "class": c }, gRam);
    }
    for (var i = 0; i < 41; i++) {
      if (i < 40) bars.push({ a: ramRect(i, 0, A_FRAC - 0.02, "ram-a"), e: ramRect(i, A_FRAC, 1 - A_FRAC, "ram-e") });
      else bars.push({ a: ramRect(i, 0, 1, "ram-h"), e: null });
    }
    for (i = 0; i < N_PICK; i++) {
      var tk = R.orient === "v"
        ? svg("rect", { width: 2.4, height: bThick, rx: 0.6, "class": "ram-tick" }, gRam)
        : svg("rect", { width: bThick, height: 2.4, rx: 0.6, "class": "ram-tick" }, gRam);
      tk.style.display = "none";
      ticks.push(tk);
    }
    if (R.orient === "v") {
      label(gRam, R.x + 12, R.y + R.h - 20, "1.9 GB read per token", "t-small");
      label(gRam, R.x + 12, R.y + R.h - 8, "of the 10.2 GB in RAM", "t-small");
    }

    /* --- chip --- */
    var C = L.chip, gChip = svg("g", null, s);
    svg("rect", { x: C.x, y: C.y, width: C.w, height: C.h, rx: 18, "class": "r-chip" }, gChip);
    label(gChip, L.chipLabel[0], L.chipLabel[1], "Intel i7-1255U, one chip", "t-chip");

    // CPU
    var P = L.cpu;
    svg("rect", { x: P.x, y: P.y, width: P.w, height: P.h, rx: 10, "class": "r-cpu" }, gChip);
    label(gChip, P.x + 12, P.y + 18, "CPU", "t-title");
    var cpuState = label(gChip, P.x + P.w - 10, P.y + 18, "", "t-state", "end");
    var pc = Math.min(38, (P.w - 46) / 4), ec = (pc - 4) / 2, cy = P.y + 30, cores = [];
    for (i = 0; i < 2; i++) cores.push(svg("rect", { x: P.x + 12 + i * (pc + 6), y: cy, width: pc, height: pc, rx: 4, "class": "core" }, gChip));
    for (i = 0; i < 8; i++) {
      cores.push(svg("rect", { x: P.x + 12 + 2 * (pc + 6) + 6 + (i % 4) * (ec + 4), y: cy + Math.floor(i / 4) * (ec + 4),
        width: ec, height: ec, rx: 3, "class": "core" }, gChip));
    }
    label(gChip, P.x + 12, cy + pc + 16, "2 big cores, 8 small ones", "t-small");
    label(gChip, P.x + 12, cy + pc + 29, "builds the graph, then waits", "t-small");

    // command queue
    var Q = L.queue;
    svg("rect", { x: Q.x, y: Q.y, width: Q.w, height: Q.h, rx: 10, "class": "r-queue" }, gChip);
    label(gChip, Q.x + 10, Q.y + 18, "Queue", "t-title");
    var qState = label(gChip, Q.x + Q.w - 10, Q.y + 18, "", "t-state", "end");
    var qc = 6, qgap = 4, cw = (Q.w - 20 - (qc - 1) * qgap) / qc, ch = Math.min(16, (Q.h - 26 - 24 - 3 * qgap) / 4);
    var cards = [];
    for (i = 0; i < 24; i++) {
      cards.push(svg("rect", { x: Q.x + 10 + (i % qc) * (cw + qgap), y: Q.y + 26 + Math.floor(i / qc) * (ch + qgap),
        width: cw, height: ch, rx: 2.5, "class": "card" }, gChip));
    }
    label(gChip, Q.x + 10, Q.y + Q.h - 8, "24 batches of work", "t-small");

    // GPU
    var G = L.gpu;
    svg("rect", { x: G.x, y: G.y, width: G.w, height: G.h, rx: 10, "class": "r-gpu" }, gChip);
    label(gChip, G.x + 12, G.y + 18, "GPU · Iris Xe, 96 execution units", "t-title");
    var gpuState = label(gChip, G.x + G.w - 10, G.y + 18, "", "t-state", "end");
    var ep = (G.w - 24) / 16, es = ep * 0.8, eus = [];
    for (i = 0; i < 96; i++) {
      eus.push(svg("rect", { x: G.x + 12 + (i % 16) * ep, y: G.y + 30 + Math.floor(i / 16) * ep,
        width: es, height: es, rx: 2.5, "class": "eu" }, gChip));
    }
    var gpuNote = label(gChip, G.x + 12, G.y + G.h - 10, "", "t-small");

    arrow(gChip, L.cpuToQueue[0], L.cpuToQueue[1], L.cpuToQueue[2], L.cpuToQueue[3]);
    arrow(gChip, L.queueToGpu[0], L.queueToGpu[1], L.queueToGpu[2], L.queueToGpu[3]);

    // memory bus with moving weights
    var gBus = svg("g", null, s), parts = [];
    L.bus.forEach(function (b, li) {
      svg("line", { x1: b[0], y1: b[1], x2: b[2], y2: b[3], "class": "bus" }, gBus);
      for (var k = 0; k < 4; k++) parts.push({ lane: b, off: k / 4 + li * 0.13, n: svg("circle", { r: 2.1, "class": "particle" }, gBus) });
    });

    /* --- layer panel: always-on part + 224 experts, or the word candidates --- */
    var Pn = L.panel, gPan = svg("g", null, s);
    var panTitle = label(gPan, Pn.x, Pn.y + 12, "", "t-title");
    var panSub = label(gPan, Pn.x, Pn.y + 27, "", "t-small");
    var gLayer = svg("g", null, gPan);
    var aoY = Pn.y + 38;
    var ao = svg("rect", { x: Pn.x, y: aoY, width: Pn.w, height: 34, rx: 6, "class": "ao" }, gLayer);
    label(gLayer, Pn.x + 10, aoY + 14, "always on", "t-ao");
    label(gLayer, Pn.x + 10, aoY + 27, "attention + shared expert", "t-small");
    label(gLayer, Pn.x, aoY + 52, "experts: the router picks 8 of 224", "t-small");
    var cols = Pn.cols, rows = N_EXP / cols, xp = Pn.w / cols, dot = Math.min(xp * 0.72, 9), exps = [];
    var gy0 = aoY + 62;
    for (i = 0; i < N_EXP; i++) {
      exps.push(svg("rect", { x: Pn.x + (i % cols) * xp + (xp - dot) / 2, y: gy0 + Math.floor(i / cols) * xp,
        width: dot, height: dot, rx: 1.8, "class": "ex" }, gLayer));
    }
    var gCand = svg("g", null, gPan), candRows = [];
    for (i = 0; i < 4; i++) {
      var cy0 = Pn.y + 50 + i * (narrow ? 28 : 34);
      var bg = svg("rect", { x: Pn.x, y: cy0 + 8, width: Pn.w, height: 8, rx: 4, "class": "cand-bg" }, gCand);
      var fg = svg("rect", { x: Pn.x, y: cy0 + 8, width: 0, height: 8, rx: 4, "class": "cand-fg" }, gCand);
      var w = label(gCand, Pn.x, cy0 + 2, "", "t-cand");
      var p = label(gCand, Pn.x + Pn.w, cy0 + 2, "", "t-small", "end");
      candRows.push({ bg: bg, fg: fg, w: w, p: p });
    }
    var candNote = label(gCand, Pn.x, Pn.y + 50 + 4 * (narrow ? 28 : 34) + 8, "scores are illustrative", "t-small");

    /* --- timeline --- */
    var TW = narrow ? 360 : 760, TH = 58, tx0 = 44, tx1 = TW - 8;
    var ts = svgRoot(root, TW, TH, "flg-timeline");
    var tdefs = svg("defs", null, ts), tWait = hatch(tdefs, "#e3e6ec", "#f6f7f9");
    function X(t) { return tx0 + (tx1 - tx0) * t / T; }
    label(ts, 0, 17, "CPU", "t-lane");
    label(ts, 0, 39, "GPU", "t-lane");
    svg("rect", { x: X(0), y: 8, width: X(BUILD) - X(0), height: 12, rx: 2, "class": "tl-cpu" }, ts);
    svg("rect", { x: X(BUILD), y: 8, width: X(G1) - X(BUILD), height: 12, fill: tWait }, ts);
    label(ts, (X(BUILD) + X(G1)) / 2, 17.5, "waiting for the GPU", "t-wait", "middle");
    svg("rect", { x: X(G1), y: 8, width: X(T) - X(G1), height: 12, rx: 2, "class": "tl-cpu" }, ts);
    for (i = 0; i < 24; i++) svg("rect", { x: X(G0 + i * BATCH) + 0.5, y: 30, width: Math.max(1, X(G0 + (i + 1) * BATCH) - X(G0 + i * BATCH) - 1), height: 12, rx: 1.5, "class": "tl-gpu" }, ts);
    label(ts, X(0), 55, "0 ms", "t-small");
    var endLbl = label(ts, X(T), 55, fmt(T, 0) + " ms", "t-small", "end");
    var head = svg("line", { x1: X(0), y1: 4, x2: X(0), y2: 46, "class": "tl-head" }, ts);
    var headT = label(ts, X(0), 55, "", "t-headtime", "middle");

    /* --- controls --- */
    var ctrl = el("div", "flg-ctrl");
    var play = button("Pause");
    var restart = button("Start over", "flg-btn-ghost");
    ctrl.appendChild(play); ctrl.appendChild(restart);
    if (!reduceMotion) root.appendChild(ctrl);

    /* --- state --- */
    var t = 0, w = 1, hold = 0, phase = "", shimmer = 0, er = rng(5), chosenCache = {};
    var state = { paused: false };
    function chosen(word, layer) {
      var k = word * 100 + layer;
      if (!chosenCache[k]) chosenCache[k] = pickExperts(k);
      return chosenCache[k];
    }
    function setSentence() {
      done.textContent = WORDS.slice(0, w).join("");
      next.textContent = "";
    }
    function render() {
      var build = t < BUILD, pick = t >= G1, gpuOn = t >= G0 && t < G1;
      var inHead = gpuOn && t >= L_END, layer = gpuOn && !inHead ? Math.floor((t - G0) / LAYER) : -1;
      var batch = gpuOn ? Math.floor((t - G0) / BATCH) : (pick ? 24 : -1);

      // CPU
      cores.forEach(function (c, k) { cls(c, "on", k === 0 && (build || pick)); });
      cpuState.textContent = build ? "building the graph" : pick ? "picking the word" : "waiting";
      cls(cpuState, "busy", build || pick);

      // queue
      var built = Math.min(24, Math.floor(t / (BUILD / 24)));
      cards.forEach(function (c, k) {
        var st = k < batch ? "done" : k === batch && gpuOn ? "run" : k < built ? "q" : "";
        c.setAttribute("class", "card" + (st ? " " + st : ""));
      });
      qState.textContent = build ? built + " of 24 ready" : gpuOn ? (24 - Math.max(0, batch)) + " left" : pick ? "empty" : "";

      // GPU
      gpuState.textContent = gpuOn ? "batch " + (batch + 1) + " of 24" : "idle";
      cls(gpuState, "busy", gpuOn);
      gpuNote.textContent = layer >= 0 ? "layer " + (layer + 1) + " of 40" : inHead ? "output head: a score for every token in the vocabulary" : "";

      // RAM highlight + bus
      bars.forEach(function (b, k) {
        cls(b.a, "on", (k === layer) || (k === 40 && inHead));
        if (b.e) cls(b.e, "dim", layer >= 0 && k !== layer);
      });
      var ch = layer >= 0 ? chosen(w, layer) : null;
      ticks.forEach(function (tkn, k) {
        if (!ch) { tkn.style.display = "none"; return; }
        tkn.style.display = "";
        var f = A_FRAC + (1 - A_FRAC) * (ch[k] + 0.5) / N_EXP;
        if (R.orient === "v") { tkn.setAttribute("x", bx0 + f * bLen - 1.2); tkn.setAttribute("y", by0 + layer * pitch); }
        else { tkn.setAttribute("x", bx0 + layer * pitch); tkn.setAttribute("y", by0 + (1 - f) * bLen - 1.2); }
      });
      var flow = gpuOn ? (t * 0.09) % 1 : 0;
      parts.forEach(function (p) {
        p.n.style.display = gpuOn ? "" : "none";
        if (!gpuOn) return;
        var u = (flow + p.off) % 1, b = p.lane;
        p.n.setAttribute("cx", b[0] + (b[2] - b[0]) * u);
        p.n.setAttribute("cy", b[1] + (b[3] - b[1]) * u);
      });

      // panel
      var showCand = inHead || pick;
      gLayer.style.display = showCand ? "none" : "";
      gCand.style.display = showCand ? "" : "none";
      if (showCand) {
        panTitle.textContent = pick ? "The CPU picks the next word" : "Output head";
        panSub.textContent = pick ? "the most likely one, here" : "248,320 scores, the top 4:";
        var cs = CANDS[w] || CANDS[1], maxp = cs[0][1];
        candRows.forEach(function (r, k) {
          var c = cs[k];
          var wd = c[0].trim();
          r.w.textContent = /^[.,?!]$/.test(wd) ? "“" + wd + "”" : wd;
          r.p.textContent = c[1] + "%";
          var grow = pick ? 1 : clamp((t - L_END) / 4, 0, 1);
          r.fg.setAttribute("width", Pn.w * 0.92 * grow * c[1] / Math.max(80, maxp));
          cls(r.fg, "win", pick && k === 0);
          cls(r.w, "win", pick && k === 0);
        });
        candNote.textContent = "scores are illustrative";
      } else {
        panTitle.textContent = layer >= 0 ? "Layer " + (layer + 1) + " of 40" : "Waiting for the first batch";
        panSub.textContent = layer >= 0 ? "what runs for this token" : "";
        cls(ao, "on", layer >= 0);
        exps.forEach(function (e, k) { cls(e, "on", !!ch && ch.indexOf(k) >= 0); });
      }

      // EU shimmer, calmer than the frame rate
      if (gpuOn && shimmer <= 0) {
        eus.forEach(function (e) { e.setAttribute("class", "eu on"); e.style.opacity = (0.35 + 0.65 * er()).toFixed(2); });
        shimmer = 90;
      } else if (!gpuOn) {
        eus.forEach(function (e) { e.setAttribute("class", "eu"); e.style.opacity = ""; });
      }

      // sentence: show the candidate being chosen
      next.textContent = pick ? CANDS[w][0][0] : "";

      // timeline
      head.setAttribute("x1", X(t)); head.setAttribute("x2", X(t));
      headT.setAttribute("x", clamp(X(t), tx0 + 30, tx1 - 46));
      headT.textContent = fmt(t, 0) + " ms";
      endLbl.style.visibility = X(t) > tx1 - 70 ? "hidden" : "";

      // status line
      var ph = build ? "build" : layer >= 0 ? "layers" : inHead ? "head" : pick ? "pick" : "";
      if (ph !== phase) {
        phase = ph;
        status.textContent = {
          build: "The CPU turns the model into 3,204 operations and packs them into 24 batches for the GPU. This takes about 7.5 ms.",
          layers: "The GPU runs the layers one after another. Each layer reads the weights of its always-on parts and the 8 experts the router picked. The CPU waits.",
          head: "After the last layer, the output head gives a score to each of the 248,320 tokens the model knows.",
          pick: "The GPU has finished. The CPU picks the word and starts the next token.",
          "": ""
        }[ph];
      }
    }

    var tk = ticker(function (dt) {
      if (hold > 0) {
        hold -= dt;
        if (hold <= 0) { w = 1; t = 0; chosenCache = {}; setSentence(); }
        return;
      }
      t += dt / SLOW;
      shimmer -= dt;
      if (t >= T) {
        t = 0;
        w++;
        setSentence();
        if (w >= WORDS.length) { hold = 2500; caret.style.visibility = "hidden"; return; }
      }
      caret.style.visibility = "";
      render();
    });
    play.addEventListener("click", function () {
      state.paused = !state.paused;
      play.textContent = state.paused ? "Play" : "Pause";
      if (state.paused) tk.stop(); else tk.start();
    });
    restart.addEventListener("click", function () {
      t = 0; w = 1; hold = 0; chosenCache = {}; setSentence(); render();
      if (state.paused) { state.paused = false; play.textContent = "Pause"; tk.start(); }
    });

    setSentence();
    if (reduceMotion) { w = 3; setSentence(); t = 40; }
    render();
    var off = whileVisible(root, tk, state);
    return { destroy: function () { tk.stop(); off(); } };
  }

  /* =====================================================================
   * Fig. 2  A matrix-vector kernel
   * ===================================================================== */
  var KERNEL_MODES = [
    { key: "plain", chip: "8-bit weights",
      text: "A kernel is a small function that the GPU runs thousands of times at once. The copies run in " +
        "workgroups. Here each workgroup takes 4 rows of the weight matrix. Its threads share out each row, " +
        "multiply it by the token's vector and add the results into one number." },
    { key: "up", chip: "2-bit IQ weights, before",
      text: "IQ2 weights are codes that point into a codebook, so each workgroup first copies the whole codebook " +
        "into its shared memory (orange) and then multiplies its 4 rows. For IQ2_S that's 8 KB of codebook for " +
        "2.6 KB of weights, and the copy repeats for every 4 rows." },
    { key: "fix", chip: "2-bit IQ weights, after",
      text: "After my change, one larger workgroup copies the codebook once, and its 8 groups of threads use the " +
        "copy for 128 rows. The figure shows two of those groups. The copy is the same size as before, but it " +
        "serves 32 times as many rows." }
  ];

  function buildKernel(root, narrow) {
    placard(root, 2, "A matrix-vector kernel and the codebook copy",
      "One expert's 512 × 2,048 weights multiplied by the token's vector. The drawing shows the first 32 rows. " +
      "The speed of the animation is only illustrative, but the byte counts are exact for the whole matrix in IQ2_S.");

    var seg = el("div", "flg-seg"), mode = KERNEL_MODES[0], segBtns = [];
    KERNEL_MODES.forEach(function (m) {
      var b = button(m.chip, "flg-chip");
      b.addEventListener("click", function () { setMode(m); });
      segBtns.push(b); seg.appendChild(b);
    });
    root.appendChild(seg);
    var explain = el("p", "flg-status flg-explain");
    root.appendChild(explain);

    var W = narrow ? 360 : 760, H = narrow ? 420 : 318;
    var ROWS = 32, COLS = 32;
    var K = narrow
      ? { mem: { x: 10, y: 10, w: 340, h: 56 }, slotX: 10, slotW: 46, mx: 66, mw: 256, my: 116, rh: 8.2, yx: 330, vecY: 96, cb: { x: 180, y: 28, w: 160, h: 28 } }
      : { mem: { x: 10, y: 34, w: 150, h: 262 }, slotX: 186, slotW: 76, mx: 276, mw: 384, my: 54, rh: 7.6, yx: 676, vecY: 34, cb: { x: 22, y: 160, w: 126, h: 38 } };
    var s = svgRoot(root, W, H, "flg-kernel-svg");
    var cwid = K.mw / COLS;

    // memory
    var M = K.mem;
    svg("rect", { x: M.x, y: M.y, width: M.w, height: M.h, rx: 10, "class": "r-ram" }, s);
    label(s, M.x + 12, M.y + 18, "RAM", "t-title");
    if (!narrow) {
      label(s, M.x + 12, M.y + 34, "the expert's weights", "t-small");
      for (var i = 0; i < 10; i++) svg("rect", { x: M.x + 12, y: M.y + 44 + i * 9, width: M.w - 24, height: 6, rx: 1.5, "class": "ram-e" }, s);
    } else {
      label(s, M.x + 12, M.y + 34, "the expert's weights", "t-small");
      for (i = 0; i < 6; i++) svg("rect", { x: M.x + 12 + i * 26, y: M.y + 40, width: 22, height: 8, rx: 1.5, "class": "ram-e" }, s);
    }
    var gCb = svg("g", null, s);
    svg("rect", { x: K.cb.x, y: K.cb.y, width: K.cb.w, height: K.cb.h, rx: 6, "class": "cb" }, gCb);
    label(gCb, K.cb.x + 10, K.cb.y + (narrow ? 18 : 16), "codebook", "t-cb");
    if (!narrow) label(gCb, K.cb.x + 10, K.cb.y + 30, "1,024 patterns, 8 KB", "t-cbsmall");

    // vector, matrix, result
    label(s, K.mx, K.vecY - 6, "the token's vector", "t-small");
    for (i = 0; i < COLS; i++) svg("rect", { x: K.mx + i * cwid + 0.5, y: K.vecY, width: cwid - 1, height: 8, rx: 1.5, "class": "vec" }, s);
    label(s, K.slotX, K.my - 8, narrow ? "groups" : "workgroups", "t-small");
    label(s, K.yx + 16, K.my - 8, "result", "t-small", "middle");
    var cells = [], res = [];
    for (var r = 0; r < ROWS; r++) {
      var row = [];
      for (var c = 0; c < COLS; c++) row.push(svg("rect", { x: K.mx + c * cwid + 0.5, y: K.my + r * K.rh + 0.5, width: cwid - 1, height: K.rh - 1, rx: 1, "class": "w" }, s));
      cells.push(row);
      res.push(svg("rect", { x: K.yx, y: K.my + r * K.rh + 0.5, width: 32, height: K.rh - 1, rx: 1.5, "class": "res" }, s));
    }
    label(s, K.mx, K.my + ROWS * K.rh + 16, "weights: rows 1-32 of 512, 2,048 per row", "t-small");

    var gSlots = svg("g", null, s), gLinks = svg("g", null, s);
    var counters = el("div", "flg-counters");
    root.appendChild(counters);
    var ctrl = el("div", "flg-ctrl"), replay = button("Replay", "flg-btn-ghost");
    ctrl.appendChild(replay);
    if (!reduceMotion) root.appendChild(ctrl);

    // jobs: workgroups with rows, teams and timing in abstract units
    var jobs = [], u = 0, total = 0, teamColors = ["#3b63d6", "#129a7f", "#7a4fd6", "#c56a12"];
    function plan() {
      jobs = [];
      gSlots.textContent = ""; gLinks.textContent = "";
      var copy = mode.key === "plain" ? 0 : 2.4, rowT = 1.1, conc = 4;
      if (mode.key === "fix") {
        jobs.push({ r0: 0, r1: 32, teams: [[0, 16], [16, 32]], start: 0, copy: copy, rows: rowT * 2.2 });
      } else {
        for (var j = 0; j < 8; j++) {
          var wave = Math.floor(j / conc);
          jobs.push({ r0: j * 4, r1: j * 4 + 4, teams: [[j * 4, j * 4 + 4]], start: wave * (copy + rowT + 0.15), copy: copy, rows: rowT });
        }
      }
      total = 0;
      jobs.forEach(function (jb, k) {
        jb.color = teamColors[k % teamColors.length];
        var y = K.my + jb.r0 * K.rh, h = (jb.r1 - jb.r0) * K.rh - 1;
        jb.slot = svg("rect", { x: K.slotX, y: y + 0.5, width: K.slotW, height: h, rx: 3, "class": "slot" }, gSlots);
        // the codebook copy is the same size whatever the number of rows it serves
        jb.fill = svg("rect", { x: K.slotX, y: y + 0.5, width: 0, height: Math.min(h, 4 * K.rh - 1), rx: 3, "class": "slot-fill" }, gSlots);
        jb.link = svg("line", { x1: K.cb.x + K.cb.w, y1: K.cb.y + K.cb.h / 2, x2: K.slotX, y2: y + Math.min(h, 4 * K.rh) / 2, "class": "cb-link" }, gLinks);
        if (narrow) { jb.link.setAttribute("x1", K.cb.x + K.cb.w / 2); jb.link.setAttribute("y1", K.cb.y + K.cb.h); }
        jb.link.style.display = "none";
        total = Math.max(total, jb.start + jb.copy + jb.rows);
      });
      var full = mode.key === "plain"
        ? { cb: 0, w: 512 * 2048 * 8.5 / 8, wg: 128 }
        : mode.key === "up" ? { cb: 128 * 8192, w: 512 * 656, wg: 128 } : { cb: 4 * 8192, w: 512 * 656, wg: 4 };
      counters.textContent = "";
      [["workgroups", String(full.wg)],
       ["codebook copied", full.cb ? kb(full.cb) : "none"],
       ["weights read", kb(full.w)],
       ["copied per byte of weights", full.cb ? fmt(full.cb / full.w, 2) + " bytes" : "0"]].forEach(function (p) {
        var b = el("div", "flg-counter");
        b.appendChild(el("b", null, p[1]));
        b.appendChild(el("span", null, p[0]));
        counters.appendChild(b);
      });
      explain.textContent = mode.text;
      segBtns.forEach(function (b, k) { cls(b, "on", KERNEL_MODES[k] === mode); b.className = "flg-btn flg-chip" + (KERNEL_MODES[k] === mode ? " on" : ""); });
    }
    function kb(b) { return b >= 1048576 ? fmt(b / 1048576, 2) + " MB" : Math.round(b / 1024) + " KB"; }

    function render() {
      var r, c;
      var lit = [], resOn = [], rowColor = [];
      for (r = 0; r < ROWS; r++) { lit.push(0); resOn.push(false); rowColor.push(null); }
      jobs.forEach(function (jb) {
        var cp = jb.copy ? clamp((u - jb.start) / jb.copy, 0, 1) : 1;
        var rp = clamp((u - jb.start - jb.copy) / jb.rows, 0, 1);
        var active = u >= jb.start && u < jb.start + jb.copy + jb.rows;
        jb.fill.setAttribute("width", jb.copy ? K.slotW * cp : 0);
        cls(jb.slot, "active", active);
        jb.link.style.display = jb.copy && u >= jb.start && cp < 1 ? "" : "none";
        jb.teams.forEach(function (tm) {
          var span = tm[1] - tm[0];
          for (var rr = tm[0]; rr < tm[1]; rr++) {
            // threads of a team work row by row; each row is swept left to right
            var local = rp * span - (rr - tm[0]);
            lit[rr] = clamp(local, 0, 1);
            resOn[rr] = local >= 1;
            rowColor[rr] = jb.color;
          }
        });
      });
      for (r = 0; r < ROWS; r++) {
        var n = Math.round(lit[r] * COLS);
        for (c = 0; c < COLS; c++) {
          var on = c < n && lit[r] < 1;
          cells[r][c].style.fill = on ? rowColor[r] : lit[r] >= 1 ? "#e3e6ee" : "";
        }
        res[r].style.fill = resOn[r] ? "#4a5878" : "";
      }
    }
    var state = { paused: false }, pauseLeft = 0;
    var tk = ticker(function (dt) {
      if (pauseLeft > 0) { pauseLeft -= dt; if (pauseLeft <= 0) u = 0; else return; }
      u += dt / 700;
      if (u > total) { u = total; render(); pauseLeft = 1800; return; }
      render();
    });
    function setMode(m) { mode = m; plan(); u = 0; pauseLeft = 0; render(); if (!state.paused) tk.start(); }
    replay.addEventListener("click", function () { u = 0; pauseLeft = 0; render(); tk.start(); });
    plan();
    if (reduceMotion) { u = 1.6; }
    render();
    var off = whileVisible(root, tk, state);
    return { destroy: function () { tk.stop(); off(); } };
  }

  /* =====================================================================
   * Fig. 3  The clues
   * ===================================================================== */
  var CLUES = [
    { name: "Nothing else running", short: "Nothing else running", lo: 8.7, hi: 8.9, k: "base",
      note: "With nothing else running, every CPU core is idle while the GPU works. turbostat: the GPU spends 4.2% of the time in RC6 and the package 2.6% in PC2." },
    { name: "Threads that wake up every 2-20 ms", short: "Threads waking every 2-20 ms", lo: 8.8, hi: 9.7, k: "slow",
      note: "Up to 500 wake-ups per second with almost no work. One thread, one per core and one that moves between cores all gave about the same result." },
    { name: "Start and end a thread, 40 per second", short: "Thread start/end, 40/s", lo: 9.1, hi: 9.5, k: "slow",
      note: "Slightly faster, but still slow." },
    { name: "Busy loop, 10% of one core", short: "Busy loop, 10% of a core", lo: 8.7, hi: 9.7, k: "slow",
      note: "The loop does real work, but too little. turbostat still shows 4.2% RC6 and 2.1% PC2." },
    { name: "Keep the GPU awake (i915 forcewake)", short: "Keep the GPU awake", lo: 7.8, hi: 8.5, k: "worse",
      note: "0.3 to 1 token per second slower than with nothing running. I drew the bar from that range." },
    { name: "Map, touch, free 64 MB, 40 per second", short: "Map/touch/free 64 MB, 40/s", lo: 10.3, hi: 10.8, k: "fast",
      note: "The kernel's memory management keeps a core busy for a while each time." },
    { name: "Start /bin/true, 40 per second", short: "Start /bin/true, 40/s", lo: 10.8, hi: 11.4, k: "fast",
      note: "Starting a process takes the kernel a lot of work. My logging loop started about 25 per second." },
    { name: "fork() and exit, 40 per second", short: "fork() and exit, 40/s", lo: 10.9, hi: 11.4, k: "fast",
      note: "turbostat: 0.0% RC6 and 0.0% PC2." },
    { name: "Busy loop, 30% of one core", short: "Busy loop, 30% of a core", lo: 10.9, hi: 11.0, k: "fast",
      note: "The most stable result, with 0.0% RC6 and 0.0% PC2. You can try this loop yourself, see the end of the post." }
  ];

  function buildClues(root, narrow) {
    placard(root, 3, "What was running next to the benchmark",
      "The same build and model each time, llama-bench, two rounds. Each bar spans the two results in tokens " +
      "per second. Click a line for details.");
    var MIN = 7.5, MAX = 12, n = CLUES.length;
    var W = narrow ? 360 : 760, rowH = narrow ? 44 : 32, top = 44;
    var x0 = narrow ? 12 : 290, x1 = narrow ? 346 : 700;
    var H = top + n * rowH + 10;
    var s = svgRoot(root, W, H, "flg-clues-svg");
    function X(v) { return x0 + (x1 - x0) * (v - MIN) / (MAX - MIN); }

    // grid and baseline band
    for (var v = 8; v <= 12; v++) {
      svg("line", { x1: X(v), y1: top - 6, x2: X(v), y2: H - 6, "class": "grid" }, s);
      label(s, X(v), top - 14, String(v), "t-axis", "middle");
    }
    label(s, x1, top - 26, "tokens per second", "t-axis", "end");
    svg("rect", { x: X(8.7), y: top - 6, width: X(8.9) - X(8.7), height: H - top, "class": "band" }, s);

    var rows = CLUES.map(function (c, i) {
      var y = top + i * rowH, cyy = narrow ? y + 30 : y + rowH / 2;
      var g = svg("g", { "class": "clue" }, s);
      svg("rect", { x: 0, y: y + 1, width: W, height: rowH - 2, rx: 6, "class": "clue-hit" }, g);
      label(g, narrow ? x0 : 8, narrow ? y + 15 : cyy + 4, narrow ? c.short : c.name, "t-clue");
      var bar = svg("line", { x1: X(8.8), y1: cyy, x2: X(8.8), y2: cyy, "class": "range " + c.k }, g);
      var val = label(g, X(c.hi) + 10, cyy + 4, "", "t-val");
      if (narrow && c.hi > 11) { val.setAttribute("x", X(c.lo) - 10); val.setAttribute("text-anchor", "end"); }
      g.addEventListener("click", function () { select(i); });
      g.addEventListener("mouseenter", function () { select(i); });
      return { g: g, bar: bar, val: val, c: c };
    });
    var note = el("p", "flg-status");
    root.appendChild(note);
    var legend = el("div", "flg-legend");
    [["base", "nothing else running"], ["slow", "still slow"], ["fast", "fast"], ["worse", "slower"]].forEach(function (p) {
      var k = el("span", "flg-key k-" + p[0]); k.appendChild(el("i")); k.appendChild(document.createTextNode(p[1]));
      legend.appendChild(k);
    });
    root.appendChild(legend);

    function select(i) {
      rows.forEach(function (r, k) { cls(r.g, "sel", k === i); });
      var c = CLUES[i];
      note.textContent = c.name + ": " + fmt(c.lo) + " to " + fmt(c.hi) + " tokens/s. " + c.note;
    }
    function draw(i, p) {
      var r = rows[i], c = r.c, e = easeOut(p);
      var a = 8.8 + (c.lo - 8.8) * e, b = 8.8 + (c.hi - 8.8) * e;
      r.bar.setAttribute("x1", X(a)); r.bar.setAttribute("x2", Math.max(X(a) + 0.01, X(b)));
      r.val.textContent = p >= 1 ? fmt(c.lo) + "-" + fmt(c.hi) : "";
    }
    var u = 0, state = { paused: false };
    var tk = ticker(function (dt) {
      u += dt / 260;
      for (var i = 0; i < n; i++) draw(i, clamp(u - i * 0.55, 0, 1));
      if (u > n * 0.55 + 1) { tk.stop(); state.paused = true; }
    });
    if (reduceMotion) for (var i = 0; i < n; i++) draw(i, 1);
    select(0);
    var off = whileVisible(root, tk, state);
    return { destroy: function () { tk.stop(); off(); } };
  }

  /* =====================================================================
   * Fig. 4  Two chips, one sentence
   * ===================================================================== */
  function buildRace(root, narrow) {
    placard(root, 4, "The same sentence on the same chip, twice",
      "Left: upstream llama.cpp with nothing else running. Right: the same, with one core kept busy. Both run 7 " +
      "times slower than real time, at the measured 8.8 and 11.0 tokens per second. The red flashes show when " +
      "the package enters PC2. I drew them longer than they really are so you can see them.");
    var SLOW = 7, BUILD = 7.5;
    var wrap = el("div", "flg-race");
    root.appendChild(wrap);
    var defs = [
      { key: "idle", title: "Every core idle", tps: 8.8, rc6: "4.2%", pc2: "2.6%" },
      { key: "busy", title: "One core kept busy", tps: 11.0, rc6: "0.0%", pc2: "0.0%" }
    ];
    var panels = defs.map(function (d, pi) {
      var p = el("div", "flg-race-panel " + d.key);
      var hd = el("div", "flg-race-head");
      hd.appendChild(el("b", null, d.title));
      var rate = el("span", "flg-race-rate", "");
      hd.appendChild(rate);
      p.appendChild(hd);
      var s = svgRoot(p, 320, 150, "flg-chip-svg");
      var pkg = svg("rect", { x: 4, y: 4, width: 312, height: 142, rx: 14, "class": "r-chip pkg" }, s);
      var pkgLbl = label(s, 302, 22, "package: running", "t-state", "end");
      label(s, 18, 24, "CPU", "t-title");
      var cores = [];
      for (var i = 0; i < 2; i++) cores.push(svg("rect", { x: 18 + i * 28, y: 32, width: 24, height: 24, rx: 4, "class": "core" }, s));
      for (i = 0; i < 8; i++) cores.push(svg("rect", { x: 78 + (i % 4) * 15, y: 32 + Math.floor(i / 4) * 13, width: 11, height: 11, rx: 2, "class": "core" }, s));
      var coreNote = label(s, 146, 48, d.key === "busy" ? "one small core busy" : "all cores idle", "t-small");
      label(s, 18, 78, "GPU", "t-title");
      var eus = [];
      for (i = 0; i < 64; i++) eus.push(svg("rect", { x: 52 + (i % 16) * 15.5, y: 68 + Math.floor(i / 16) * 13, width: 12, height: 10, rx: 2, "class": "eu" }, s));
      var bticks = [];
      for (i = 0; i < 24; i++) bticks.push(svg("rect", { x: 52 + i * 10.3, y: 125, width: 8, height: 6, rx: 1.5, "class": "bt" }, s));
      label(s, 18, 131, "batch", "t-small");
      var sent = el("div", "flg-race-sentence");
      var sd = el("span"); sent.appendChild(sd); sent.appendChild(el("span", "flg-caret"));
      p.appendChild(sent);
      var stats = el("div", "flg-race-stats");
      stats.innerHTML = "";
      var st1 = el("div", "flg-stat"); st1.appendChild(el("b", null, fmt(d.tps) + " tokens/s")); st1.appendChild(el("span", null, fmt(1000 / d.tps, 0) + " ms per token"));
      var st2 = el("div", "flg-stat"); st2.appendChild(el("b", null, d.pc2 + " / " + d.rc6)); st2.appendChild(el("span", null, "package PC2 / GPU RC6"));
      stats.appendChild(st1); stats.appendChild(st2);
      p.appendChild(stats);
      wrap.appendChild(p);
      return { d: d, tokMs: 1000 / d.tps, t: 0, w: 0, flash: 0, nextFlash: 20 + pi * 10, cores: cores, eus: eus, bticks: bticks,
        pkg: pkg, pkgLbl: pkgLbl, sd: sd, rate: rate, er: rng(11 + pi), shimmer: 0, coreNote: coreNote, el: p };
    });
    var ctrl = el("div", "flg-ctrl"), replay = button("Replay", "flg-btn-ghost");
    ctrl.appendChild(replay);
    if (!reduceMotion) root.appendChild(ctrl);

    function renderPanel(P, dt) {
      var t = P.t, finished = P.w >= WORDS.length - 1;
      var build = !finished && t < BUILD;
      var gpuOn = !finished && t >= 0.5 && t < P.tokMs - 2;
      P.cores.forEach(function (c, k) {
        c.setAttribute("class", "core" + (k === 0 && build ? " on" : "") + (k === 2 && P.d.key === "busy" && !finished ? " spin" : ""));
      });
      var batch = gpuOn ? Math.floor((t - 0.5) / ((P.tokMs - 2.5) / 24)) : (finished ? 24 : -1);
      P.bticks.forEach(function (b, k) { b.setAttribute("class", "bt" + (k < batch ? " done" : k === batch ? " run" : "")); });
      P.shimmer -= dt;
      if (gpuOn && P.shimmer <= 0) {
        P.eus.forEach(function (e) { e.setAttribute("class", "eu on"); e.style.opacity = (0.35 + 0.65 * P.er()).toFixed(2); });
        P.shimmer = 90;
      } else if (!gpuOn) P.eus.forEach(function (e) { e.setAttribute("class", "eu"); e.style.opacity = ""; });
      var pc2 = P.flash > 0;
      cls(P.pkg, "pc2", pc2);
      P.pkgLbl.textContent = finished ? "done" : pc2 ? "package: PC2" : "package: running";
      cls(P.pkgLbl, "alert", pc2);
      P.sd.textContent = WORDS.slice(0, P.w + 1).join("");
      P.rate.textContent = finished ? "finished" : "token " + (P.w + 1) + " of " + (WORDS.length - 1);
      cls(P.el, "won", finished && P.d.key === "busy");
    }
    var state = { paused: false };
    var tk = ticker(function (dt) {
      var allDone = true;
      panels.forEach(function (P) {
        if (P.w < WORDS.length - 1) {
          allDone = false;
          var dm = dt / SLOW;
          P.t += dm;
          if (P.flash > 0) P.flash -= dm;
          // PC2 only while every core sleeps: in the idle panel, between the build and the end of the token
          if (P.d.key === "idle" && P.t > BUILD) {
            P.nextFlash -= dm;
            if (P.nextFlash <= 0) { P.flash = 9; P.nextFlash = 60 + P.er() * 120; }
          }
          if (P.t >= P.tokMs) { P.t -= P.tokMs; P.w++; }
        }
        renderPanel(P, dt);
      });
      if (allDone) { tk.stop(); state.paused = true; }
    });
    function reset() {
      panels.forEach(function (P, i) { P.t = 0; P.w = 0; P.flash = 0; P.nextFlash = 20 + i * 10; });
    }
    replay.addEventListener("click", function () { reset(); state.paused = false; tk.start(); });
    reset();
    if (reduceMotion) panels.forEach(function (P) { P.w = WORDS.length - 1; });
    panels.forEach(function (P) { renderPanel(P, 0); });
    var off = whileVisible(root, tk, state);
    return { destroy: function () { tk.stop(); off(); } };
  }

  /* =====================================================================
   * Fig. 5  Energy
   * ===================================================================== */
  function buildEnergy(root, narrow) {
    placard(root, 5, "Watts times seconds",
      "Qwen4, 128 tokens, upstream llama.cpp with and without spinning. The height of each block is the power the " +
      "whole laptop draws (RAPL psys, screen off) and the width is the time the run takes, so the area is the energy.");
    var TOK = 128, IDLE = 3.8;
    var runs = [
      { key: "sleep", name: "Sleeping while waiting", tps: 7.34, w: 33.3 },
      { key: "spin", name: "Spinning while waiting", tps: 8.56, w: 40.5 }
    ];
    runs.forEach(function (r) { r.s = TOK / r.tps; });
    var Tmax = runs[0].s, WMAX = 44;
    var W = narrow ? 360 : 760, H = narrow ? 330 : 268;
    var x0 = narrow ? 14 : 214, x1 = W - 14, bandH = 92;
    var rowsY = narrow ? [34, 168] : [16, 128];
    var s = svgRoot(root, W, H, "flg-energy-svg");
    var defs = svg("defs", null, s), tailFill = hatch(defs, "#d8dce4", "#f1f2f5");
    function X(sec) { return x0 + (x1 - x0) * sec / Tmax; }
    var axisY = rowsY[1] + bandH + 14;
    [0, 5, 10, 15].forEach(function (v) {
      svg("line", { x1: X(v), y1: rowsY[0], x2: X(v), y2: axisY - 6, "class": "grid" }, s);
      label(s, X(v), axisY + 8, v + " s", "t-axis", "middle");
    });
    var items = runs.map(function (r, i) {
      var y = rowsY[i], base = y + bandH, h = bandH * r.w / WMAX;
      svg("line", { x1: x0, y1: base, x2: x1, y2: base, "class": "baseline" }, s);
      if (narrow) {
        label(s, x0, y - 16, r.name, "t-title");
        label(s, x0, y - 3, fmt(r.w) + " W · " + fmt(r.tps, 2) + " tokens/s", "t-small");
      } else {
        label(s, 8, y + 40, r.name, "t-title");
        label(s, 8, y + 56, fmt(r.w) + " W while generating", "t-small");
        label(s, 8, y + 70, fmt(r.tps, 2) + " tokens/s", "t-small");
      }
      var tail = svg("rect", { x: X(r.s), y: base - bandH * IDLE / WMAX, width: 0, height: bandH * IDLE / WMAX, fill: tailFill }, s);
      var box = svg("rect", { x: x0, y: base - h, width: 0, height: h, rx: 3, "class": "eblock " + r.key }, s);
      var big = label(s, x0 + 12, base - h + 26, "", "t-joule");
      var small = label(s, x0 + 12, base - h + 42, "", "t-joule-small");
      return { r: r, tail: tail, box: box, big: big, small: small };
    });
    var opts = el("label", "flg-switch");
    var cb = el("input"); cb.type = "checkbox";
    opts.appendChild(cb);
    opts.appendChild(el("span", "flg-switch-ui"));
    opts.appendChild(document.createTextNode("Also count the idle laptop (3.8 W) until the slower run is done"));
    root.appendChild(opts);
    var verdict = el("p", "flg-status");
    root.appendChild(verdict);
    var ctrl = el("div", "flg-ctrl"), replay = button("Replay", "flg-btn-ghost");
    ctrl.appendChild(replay);
    if (!reduceMotion) root.appendChild(ctrl);

    function joules(r, tail) { return r.w * r.s + (tail ? IDLE * (Tmax - r.s) : 0); }
    function render(sec) {
      var tail = cb.checked && sec >= Tmax;
      items.forEach(function (it) {
        var run = Math.min(sec, it.r.s);
        it.box.setAttribute("width", X(run) - x0);
        it.tail.setAttribute("width", tail ? X(Tmax) - X(it.r.s) : 0);
        var j = it.r.w * run + (tail ? IDLE * (Tmax - it.r.s) : 0);
        it.big.textContent = fmt(j, 0) + " J";
        it.small.textContent = sec >= it.r.s ? fmt(j / TOK, 2) + " J per token" : fmt(run, 1) + " s";
      });
      if (sec >= Tmax) {
        var a = joules(runs[0], cb.checked), b = joules(runs[1], cb.checked);
        verdict.textContent = "Spinning finishes " + fmt(100 * (1 - runs[1].s / runs[0].s), 0) + "% sooner and uses " +
          fmt(100 * (b / a - 1), 1) + "% more energy per token" + (cb.checked ? ", counting the idle laptop." : ".");
      } else verdict.textContent = "";
    }
    var sec = 0, state = { paused: false };
    var tk = ticker(function (dt) {
      sec += dt / 1000 * 4;
      if (sec >= Tmax) { sec = Tmax; tk.stop(); state.paused = true; }
      render(sec);
    });
    cb.addEventListener("change", function () { render(sec); });
    replay.addEventListener("click", function () { sec = 0; state.paused = false; tk.start(); });
    if (reduceMotion) sec = Tmax;
    render(sec);
    var off = whileVisible(root, tk, state);
    return { destroy: function () { tk.stop(); off(); } };
  }

  /* =====================================================================
   * Fig. 6  Results
   * ===================================================================== */
  function buildResults(root, narrow) {
    placard(root, 6, "All of it together",
      "Qwen4-35B-A3B on the Iris Xe, llama-bench token generation, two rounds each. The light end of each bar " +
      "shows the spread between the rounds.");
    var kpis = el("div", "flg-kpis");
    [["11.1", "tokens per second", "from 7.6 upstream"],
     ["+46%", "both changes", "+11% and +16% alone"],
     ["9.0 s", "for a 100-token answer", "was 13.2 s"],
     ["+4%", "energy per token", "for the spinning"]].forEach(function (k) {
      var c = el("div", "flg-kpi");
      c.appendChild(el("b", null, k[0])); c.appendChild(el("span", null, k[1])); c.appendChild(el("small", null, k[2]));
      kpis.appendChild(c);
    });
    root.appendChild(kpis);
    var data = [
      { name: "Upstream llama.cpp", lo: 7.55, hi: 7.60, k: "base" },
      { name: "+ kernels for this GPU", lo: 8.33, hi: 8.51, k: "kern" },
      { name: "+ spinning while waiting", lo: 8.76, hi: 8.88, k: "spin" },
      { name: "+ both", lo: 10.95, hi: 11.21, k: "both" }
    ];
    var W = narrow ? 360 : 760, rowH = narrow ? 52 : 40, H = data.length * rowH + 30;
    var x0 = narrow ? 12 : 210, x1 = W - (narrow ? 60 : 110), MAX = 12;
    var s = svgRoot(root, W, H, "flg-results-svg");
    function X(v) { return x0 + (x1 - x0) * v / MAX; }
    [0, 4, 8, 12].forEach(function (v) {
      svg("line", { x1: X(v), y1: 4, x2: X(v), y2: H - 22, "class": "grid" }, s);
      label(s, X(v), H - 8, v + (v === 12 ? " tok/s" : ""), "t-axis", "middle");
    });
    var bars = data.map(function (d, i) {
      var y = 6 + i * rowH, by = narrow ? y + 20 : y + 8;
      label(s, narrow ? x0 : 8, narrow ? y + 13 : y + 23, d.name, "t-clue");
      var b = svg("rect", { x: x0, y: by, width: 0, height: 20, rx: 4, "class": "rbar " + d.k }, s);
      var sp = svg("rect", { x: x0, y: by, width: 0, height: 20, "class": "rspread " + d.k }, s);
      var v = label(s, x0, by + 15, "", "t-rval");
      var sec = narrow ? null : label(s, W - 8, by + 15, "", "t-small", "end");
      return { d: d, b: b, sp: sp, v: v, sec: sec };
    });
    if (!narrow) label(s, W - 8, 0 + 12, "100 tokens", "t-small", "end");
    function render(p) {
      bars.forEach(function (it) {
        var lo = it.d.lo * p, mid = (it.d.lo + it.d.hi) / 2;
        it.b.setAttribute("width", X(lo) - x0);
        it.sp.setAttribute("x", X(lo));
        it.sp.setAttribute("width", (X(it.d.hi) - X(it.d.lo)) * p);
        it.v.setAttribute("x", X(it.d.hi * p) + 8);
        it.v.textContent = fmt(mid * p, 1);
        if (it.sec) it.sec.textContent = p >= 1 ? fmt(100 / mid, 1) + " s" : "";
      });
    }
    var u = 0, state = { paused: false };
    var tk = ticker(function (dt) {
      u = Math.min(1, u + dt / 1400);
      render(easeOut(u));
      if (u >= 1) { tk.stop(); state.paused = true; }
    });
    render(reduceMotion ? 1 : 0);
    var off = whileVisible(root, tk, state);
    return { destroy: function () { tk.stop(); off(); } };
  }

  /* ---------------- boot ---------------- */
  document.addEventListener("DOMContentLoaded", function () {
    [["flg-token", buildToken], ["flg-kernel", buildKernel], ["flg-clues", buildClues],
     ["flg-race", buildRace], ["flg-energy", buildEnergy], ["flg-results", buildResults]].forEach(function (m) {
      var n = document.getElementById(m[0]);
      if (n) mount(n, m[1]);
    });
  });
})();
