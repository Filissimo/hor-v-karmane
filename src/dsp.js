/* Подгонка голоса к опоре. Работает в фоне (Worker). Кадр анализа = 5 мс. */
(function (root) {
  const SR = 22000, HOP = 110, N = 1024, FPS = 200;

  function toRate(x, sr) {                     // грубое понижение частоты: среднее по отрезку
    const r = sr / SR, n = Math.floor(x.length / r), y = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.floor(i * r), b = Math.max(a + 1, Math.floor((i + 1) * r));
      let s = 0; for (let j = a; j < b; j++) s += x[j];
      y[i] = s / (b - a);
    }
    return y;
  }
  const cos = new Float32Array(N / 2), sin = new Float32Array(N / 2), han = new Float32Array(N), rev = new Uint16Array(N);
  for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / N); sin[i] = -Math.sin(2 * Math.PI * i / N); }
  for (let i = 0; i < N; i++) { han[i] = .5 - .5 * Math.cos(2 * Math.PI * i / N); let r = 0; for (let b = 0; b < 10; b++) if (i >> b & 1) r |= 512 >> b; rev[i] = r; }
  function fft(re, im) {
    for (let s = 2; s <= N; s <<= 1) {
      const h = s >> 1, st = N / s;
      for (let i = 0; i < N; i += s) for (let j = 0; j < h; j++) {
        const c = cos[j * st], d = sin[j * st], p = i + j, q = p + h;
        const a = re[q] * c - im[q] * d, b = re[q] * d + im[q] * c;
        re[q] = re[p] - a; im[q] = im[p] - b; re[p] += a; im[p] += b;
      }
    }
  }
  const B = 36, edge = [];
  for (let b = 0; b <= B; b++) edge.push(Math.round(90 * Math.pow(8000 / 90, b / B) * N / SR));
  for (let b = 1; b <= B; b++) if (edge[b] <= edge[b - 1]) edge[b] = edge[b - 1] + 1;

  // Начала слогов (on) и громкость (env)
  function features(x, sr) {
    const y = toRate(x, sr), n = Math.max(1, Math.floor((y.length - N) / HOP) + 1);
    const rms = new Float32Array(n), L = new Float32Array(n * B), re = new Float32Array(N), im = new Float32Array(N);
    for (let t = 0; t < n; t++) { let s = 0; for (let i = 0; i < N; i++) { const v = y[t * HOP + i] || 0; s += v * v; } rms[t] = Math.sqrt(s / N); }
    const ref = Float32Array.from(rms).sort()[Math.floor(n * .92)] || 1e-6;
    for (let t = 0; t < n; t++) {
      for (let i = 0; i < N; i++) { re[rev[i]] = (y[t * HOP + i] || 0) * han[i] / ref; im[i] = 0; }
      fft(re, im);
      for (let b = 0; b < B; b++) {
        let s = 0; for (let k = edge[b]; k < edge[b + 1]; k++) s += re[k] * re[k] + im[k] * im[k];
        L[t * B + b] = Math.log(1 + Math.sqrt(s / (edge[b + 1] - edge[b])) * .5);
      }
    }
    let on = new Float32Array(n), env = new Float32Array(n);
    for (let t = 0; t < n; t++) {
      env[t] = Math.min(1, Math.max(0, 1 + 20 * Math.log10(rms[t] / ref + 1e-9) / 36));
      if (t > 3) { let s = 0; for (let b = 0; b < B; b++) { const d = L[t * B + b] - L[(t - 4) * B + b]; if (d > 0) s += d; } on[t] = s * (env[t] > .15 ? 1 : 0); }
    }
    const m = box(on, 50);
    for (let t = 0; t < n; t++) on[t] = Math.sqrt(Math.max(0, on[t] - m[t] * 1.1));
    on = box(box(on, 3), 3);
    return { on, env };
  }
  function box(a, r) {
    const n = a.length, o = new Float32Array(n); let s = 0, c = 0;
    for (let i = 0; i < Math.min(r, n); i++) { s += a[i]; c++; }
    for (let i = 0; i < n; i++) { if (i + r < n) { s += a[i + r]; c++; } if (i - r - 1 >= 0) { s -= a[i - r - 1]; c--; } o[i] = s / c; }
    return o;
  }

  const LO = -40, HI = 190, at = (a, i) => i >= 0 && i < a.length ? a[i] : 0;
  // насколько совпадают слоги (r) и громкость (e) при каждом сдвиге
  function curve(g, v, n0) {
    const n = g.on.length, r = [], e = [];
    let first = 0; for (let t = 20; t < v.env.length; t++) { let ok = 1; for (let j = 0; j < 16; j++) if (at(v.env, t + j) < .45) { ok = 0; break; } if (ok) { first = t - n0; break; } }
    const w = t => t > first - 200 && t < first + 2000 ? 2.5 : 1;       // вступление важнее
    let mg = 0, mv = 0; for (const a of g.env) mg += a; for (const a of v.env) mv += a; mg /= n; mv /= v.env.length || 1;
    for (let l = LO; l <= HI; l++) {
      let s = 0, a = 0, b = 0, S = 0, A = 0, C = 0;
      for (let t = 0; t < n; t++) {
        const k = w(t), x = g.on[t], y = at(v.on, t + n0 + l); s += k * x * y; a += k * x * x; b += k * y * y;
        const p = g.env[t] - mg, q = at(v.env, t + n0 + l) - mv; S += k * p * q; A += k * p * p; C += k * q * q;
      }
      r.push(s / Math.sqrt(a * b + 1e-9)); e.push(S / Math.sqrt(A * C + 1e-9));
    }
    return { r, e };
  }
  /* g, v — признаки опоры и голоса; nominal — где в записи голоса началась опора (сек);
     hint — задержка соседних окошек (сек) или null. Ответ: lag — общий сдвиг, path — сдвиг по секундам. */
  function pick(c, hint, PS, EW) {
    const m = hint == null ? .3 : hint; let best = -9, bl = 0;
    const sc = c.r.map((r, i) => { const z = ((i + LO) / FPS - m) / PS, q = (r + EW * c.e[i]) * Math.exp(-.5 * z * z); if (q > best) { best = q; bl = i + LO; } return q; });
    return { sc, best, bl, raw: c.r[bl - LO] };
  }
  function align(g, v, nominal, hint, local) {
    const n0 = Math.round(nominal * FPS), n = g.on.length, { sc, best, bl, raw } = pick(curve(g, v, n0), hint, 1, .35);
    // второй по силе пик в стороне: насколько ответ однозначен
    let second = 0; for (let l = LO; l <= HI; l++) if (Math.abs(l - bl) > 16) second = Math.max(second, sc[l - LO]);
    const K = Math.max(2, Math.ceil(n / FPS) + 1), D = 24, W = 2 * D + 1, path = new Float32Array(K).fill(bl / FPS);
    if (local) {
      const cost = new Float32Array(K * W), R = 2.5 * FPS; let peak = 1e-9;
      for (let k = 0; k < K; k++) for (let d = -D; d <= D; d++) {
        let s = 0; const c = k * FPS;
        for (let t = Math.max(0, c - R); t < Math.min(n, c + R); t++) { const h = 1 - Math.abs(t - c) / R; s += h * g.on[t] * at(v.on, t + n0 + bl + d); }
        cost[k * W + d + D] = s; if (s > peak) peak = s;
      }
      const tot = new Float32Array(K * W), from = new Int16Array(K * W);
      for (let k = 0; k < K; k++) for (let i = 0; i < W; i++) {
        const c = cost[k * W + i] / peak - .00012 * (i - D) * (i - D); let b = k ? -1e9 : 0, f = i;
        if (k) for (let j = Math.max(0, i - 8); j <= Math.min(W - 1, i + 8); j++) { const q = tot[(k - 1) * W + j] - .008 * (i - j) * (i - j); if (q > b) { b = q; f = j; } }
        tot[k * W + i] = b + c; from[k * W + i] = f;
      }
      let i = 0; for (let j = 0; j < W; j++) if (tot[(K - 1) * W + j] > tot[(K - 1) * W + i]) i = j;
      for (let k = K - 1; k >= 0; k--) { path[k] = (bl + i - D) / FPS; i = from[k * W + i]; }
      const p = Float32Array.from(path); for (let k = 0; k < K; k++) path[k] = (p[Math.max(0, k - 1)] + 2 * p[k] + p[Math.min(K - 1, k + 1)]) / 4;
    }
    return { lag: bl / FPS, path: Array.from(path), sure: raw, ratio: second / (best + 1e-9) };
  }
  function lagAt(path, t) {
    if (t <= 0) return path[0]; const k = Math.floor(t); if (k >= path.length - 1) return path[path.length - 1];
    return path[k] + (path[k + 1] - path[k]) * (t - k);
  }

  /* Растяжение без смены высоты (WSOLA). Звук копируется как есть; стык ставится только когда он нужен,
     по возможности в паузе, а в громком месте только там, где волна хорошо совпала сама с собой. */
  function warp(x, sr, nominal, path, info) {
    const H = Math.round(.02 * sr), W = 2 * H, ms = sr / 1000, S = Math.round(13 * ms);
    const len = Math.max(H, Math.floor(x.length - (nominal + path[path.length - 1]) * sr)), y = new Float32Array(len + W);
    const win = new Float32Array(W); for (let i = 0; i < W; i++) win[i] = .5 - .5 * Math.cos(2 * Math.PI * i / W);
    const get = i => i >= 0 && i < x.length ? x[i] : 0;
    const E = new Float32Array(Math.ceil(x.length / H) + 1); for (let i = 0; i < x.length; i++) E[i / H | 0] += x[i] * x[i];
    const ref = Float32Array.from(E).sort()[Math.floor(E.length * .92)] || 1e-9;
    const quiet = i => { const k = Math.floor(i / H); return Math.max(E[k] || 0, E[k + 1] || 0, E[k + 2] || 0) < ref * .003; };
    let p = 0;
    for (let k = -1; k * H < len; k++) {
      const o = k * H, want = Math.round(o + (nominal + lagAt(path, o / sr)) * sr);
      if (k < 0) p = want; else {
        const nat = p + H, off = Math.abs(nat - want); p = nat;
        if (off > 3 * ms && quiet(nat) && quiet(want)) { p = want; if (info) info.quiet++; }
        else if (off > 14 * ms) {
          const score = (c, st) => { let s = 0, e = 1e-9, g = 1e-9; for (let i = 0; i < W; i += st) { const u = get(c + i), v = get(nat + i); s += u * v; e += u * u; g += v * v; } return s / Math.sqrt(e * g); };
          let b = -1, bi = want;
          for (let c = want - S; c <= want + S; c += 4) { const s = score(c, 5); if (s > b) { b = s; bi = c; } }
          b = -1; for (let c = bi - 4, e = bi + 4; c <= e; c++) { const s = score(c, 2); if (s > b) { b = s; bi = c; } }
          if (b > .85 || off > 35 * ms) { p = bi; if (info) { info.loud++; info.worst = Math.min(info.worst, b); } }
        }
      }
      for (let i = 0; i < W; i++) { const q = o + i; if (q >= 0) y[q] += get(p + i) * win[i]; }
    }
    const f = Math.min(Math.round(12 * ms), len >> 1); for (let i = 0; i < f; i++) { y[i] *= i / f; y[len - 1 - i] *= i / f; }
    return y.subarray(0, len);
  }
  /* Чистка шума. Образец шума берётся из самых тихих мест записи, вычитается с ограничением снизу,
     чтобы голос не булькал, а в паузах дорожка плавно приглушается. */
  const M = 2048, Q = 512, BIN = M / 2 + 1, c2 = new Float32Array(M / 2), s2 = new Float32Array(M / 2), wq = new Float32Array(M), rv = new Uint16Array(M);
  for (let i = 0; i < M / 2; i++) { c2[i] = Math.cos(2 * Math.PI * i / M); s2[i] = -Math.sin(2 * Math.PI * i / M); }
  for (let i = 0; i < M; i++) { wq[i] = Math.sqrt(.5 - .5 * Math.cos(2 * Math.PI * i / M)); let q = 0; for (let b = 0; b < 11; b++) if (i >> b & 1) q |= 1024 >> b; rv[i] = q; }
  function fftM(re, im) {
    for (let i = 0; i < M; i++) { const j = rv[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let s = 2; s <= M; s <<= 1) {
      const h = s >> 1, st = M / s;
      for (let i = 0; i < M; i += s) for (let j = 0; j < h; j++) {
        const c = c2[j * st], d = s2[j * st], p = i + j, q = p + h, a = re[q] * c - im[q] * d, b = re[q] * d + im[q] * c;
        re[q] = re[p] - a; im[q] = im[p] - b; re[p] += a; im[p] += b;
      }
    }
  }
  const CLEAN = { soft: { floor: .32, over: 1.3, gate: .2, open: 1.6 }, hard: { floor: .13, over: 2, gate: .05, open: 1.7 } };
  function clean(x, sr, level) {
    const o = CLEAN[level]; if (!o || x.length < sr) return x;
    const T = Math.ceil((x.length + M) / Q), re = new Float32Array(M), im = new Float32Array(M), lo = Math.round(130 * M / sr), hi = Math.round(7000 * M / sr);
    const load = t => { const a = t * Q - (M - Q); for (let i = 0; i < M; i++) { const j = a + i; re[i] = j >= 0 && j < x.length ? x[j] * wq[i] : 0; im[i] = 0; } };
    // громкость кадров без спектра: по ней находим тихие места
    const e = new Float32Array(T); for (let t = 0; t < T; t++) { const a = t * Q - (M - Q); if (a < 0 || a + M > x.length) continue; let s = 0; for (let i = 0; i < M; i += 2) { const v = x[a + i]; s += v * v; } e[t] = s; }
    const so = Float32Array.from(e).filter(v => v > M / 2 * 1e-11).sort(); if (so.length < 40) return x;
    const p8 = so[Math.floor(so.length * .08)], p90 = so[Math.floor(so.length * .9)], paused = p90 / p8 > 12;
    if (p90 / p8 > 1e7) return x;
    const pick = []; for (let t = 0; t < T; t++) if (e[t] > M / 2 * 1e-11 && e[t] <= p8 * (paused ? 2.2 : 1.2)) pick.push(t);
    const step = Math.max(1, pick.length / 400), nz = new Float32Array(BIN); let c = 0;
    for (let k = 0; k < pick.length; k += step) { load(pick[Math.floor(k)]); fftM(re, im); for (let b = 0; b < BIN; b++) nz[b] += re[b] * re[b] + im[b] * im[b]; c++; }
    for (let b = 0; b < BIN; b++) nz[b] /= c;
    // острые пики в образце могут быть тихой нотой, а не шумом: ограничиваем их соседями
    const md = new Float32Array(BIN), cap = paused ? 8 : 1.5; for (let b = 0; b < BIN; b++) md[b] = Float32Array.from(nz.subarray(Math.max(0, b - 20), b + 21)).sort()[Math.min(20, b)] * cap;
    let NB = 0; for (let b = 0; b < BIN; b++) { nz[b] = Math.min(nz[b], md[b]) * o.over + 1e-12; if (b >= lo && b <= hi) NB += nz[b] / o.over; }
    // где поют: открываемся заранее, закрываемся не сразу
    const on = new Uint8Array(T), y = new Float32Array(x.length), pr = new Float32Array(BIN).fill(1), G = new Float32Array(BIN), g2 = new Float32Array(BIN), PW = new Float32Array(T);
    
    for (let t = 0; t < T; t++) {
      load(t); fftM(re, im); let P = 0;
      for (let b = 0; b < BIN; b++) {
        const p = re[b] * re[b] + im[b] * im[b], post = p / nz[b], xi = .94 * pr[b] + .06 * Math.max(0, post - 1); let g = xi / (1 + xi);
        // начало слога: не ждём сглаживания
        if (post > 12) g = Math.max(g, 1 - 1 / Math.sqrt(post)); pr[b] = g * g * post; G[b] = Math.max(o.floor, g); if (b >= lo && b <= hi) P += p;
      }
      PW[t] = P / NB;
      for (let b = 0; b < BIN; b++) g2[b] = (G[b ? b - 1 : 0] + 2 * G[b] + G[b < BIN - 1 ? b + 1 : b]) / 4;
      for (let b = 0; b < BIN; b++) { re[b] *= g2[b]; im[b] *= -g2[b]; if (b && b < M / 2) { re[M - b] = re[b]; im[M - b] = -im[b]; } }
      fftM(re, im); const a = t * Q - (M - Q); for (let i = 0; i < M; i++) { const j = a + i; if (j >= 0 && j < x.length) y[j] += re[i] * wq[i] / M / 2; }
    }
    if (paused) {
      const ahead = Math.round(.09 * sr / Q), hold = Math.round(.35 * sr / Q);
      const PS = box(PW, 3);
      for (let t = 0; t < T; t++) if (PS[t] > o.open || PW[t] > 4 && (PW[t + 1] > 4 || PW[t - 1] > 4)) for (let k = Math.max(0, t - ahead); k <= Math.min(T - 1, t + hold); k++) on[k] = 1;
      let g = on[0] ? 1 : o.gate; const up = 1 - Math.exp(-1 / (.012 * sr)), dn = 1 - Math.exp(-1 / (.13 * sr));
      for (let i = 0; i < y.length; i++) { const w = on[Math.min(T - 1, Math.round((i + M / 2) / Q))] ? 1 : o.gate; g += (w - g) * (w > g ? up : dn); y[i] *= g; }
    }
    return y;
  }
  /* Ровность внутри дорожки: медленная «рука на громкости». Тихие места подтягиваем, громкие придерживаем,
     но не до конца. Мерим ближе к слуху (низ приглушён), паузы и шум не поднимаем. */
  function even(x, sr, level) {
    const v0 = Math.max(0, Math.min(1, level / 100)); if (!v0 || x.length < sr) return x;      // level: 0 — как спето, 100 — всё ровно
    const o = { k: v0, up: 4 + 14 * v0, down: 4 + 14 * v0 };
    const F = Math.round(sr / 100), n = Math.ceil(x.length / F), L = new Float32Array(n), a = Math.exp(-2 * Math.PI * 180 / sr);
    let p1 = 0, y1 = 0, p2 = 0, y2 = 0;
    for (let t = 0; t < n; t++) { let s = 0; const e = Math.min(x.length, (t + 1) * F); for (let i = t * F; i < e; i++) { const v = x[i]; y1 = a * (y1 + v - p1); p1 = v; y2 = a * (y2 + y1 - p2); p2 = y1; s += y2 * y2; } L[t] = s / F; }
    const P = box(L, 4), D = P.map(v => 10 * Math.log10(v + 1e-12)), so = Float32Array.from(D).sort(), top = so[Math.floor(n * .95)], low = so[Math.floor(n * .08)];
    // поют там, где громче и шума, и далёкого хвоста; без пауз порог по шуму не нужен
    const gate = Math.max(top - 34, top - low > 20 ? low + 9 : -200), w = D.map(v => Math.max(0, Math.min(1, (v - gate) / 4)));
    const act = Array.from(D).filter((v, t) => w[t] > .9).sort((p, q) => p - q); if (act.length < 50) return x;
    const mid = act[act.length >> 1], blur = (v, r) => box(box(v, r), r);
    // сначала ровняем фразы (около полсекунды), а ближе к концу ползунка ещё и отдельные слоги
    const G = new Float32Array(n + 1);
    const pass = (r, k) => {
      const W1 = blur(w, r), E1 = blur(P.map((v, t) => v * w[t] * Math.pow(10, G[t] / 10)), r), g = new Float32Array(n);
      for (let t = 0; t < n; t++) g[t] = (mid - 10 * Math.log10(E1[t] / (W1[t] + 1e-6) + 1e-12)) * k * w[t];
      const q = Math.max(3, Math.round(r * .8)), W2 = blur(w, q), G2 = blur(g, q);
      for (let t = 0; t < n; t++) G[t] = Math.max(-o.down, Math.min(o.up, G[t] + G2[t] / (W2[t] + .08)));
    };
    pass(14, o.k); if (v0 > .6) pass(5, (v0 - .6) * 2);
    for (let t = 0; t < n; t++) G[t] = Math.pow(10, G[t] / 20); G[n] = G[n - 1];
    const y = new Float32Array(x.length); for (let i = 0; i < x.length; i++) { const q = Math.max(0, i / F - .5), t = Math.floor(q); y[i] = x[i] * (G[t] + (G[t + 1] - G[t]) * (q - t)); }
    return y;
  }
  root.DSP = { even, clean, curve, pick, features, align, warp, lagAt };
  if (typeof importScripts === 'function') {
    let G = null, gid = null, last = null, lastKey = null;
    root.onmessage = e => {
      const m = e.data; let r = m.fit;
      try {
        if (!r) { if (gid !== m.gid) { G = features(m.guide, m.gsr); gid = m.gid; } r = align(G, features(m.voice, m.sr), m.nominal, m.hint, m.local); }
        const key = m.key + '|' + m.clean + '|' + m.even; if (lastKey !== key) { last = even(clean(m.voice, m.sr, m.clean), m.sr, m.even); lastKey = key; }
        const pcm = Float32Array.from(warp(last, m.sr, m.nominal, r.path));
        root.postMessage({ id: m.id, fit: r, pcm }, [pcm.buffer]);
      } catch (err) { root.postMessage({ id: m.id, error: String(err) }); }
    };
  }
})(typeof self !== 'undefined' ? self : globalThis);
