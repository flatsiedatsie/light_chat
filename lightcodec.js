/*
 * LightCodec: turns text into on/off light pulses and back.
 *
 * Modulation: on-off keying. Time is divided into equal "units" (bit periods)
 * of T milliseconds. In each unit the light is either ON (1) or OFF (0).
 * Idle state is OFF.
 *
 * Transmission layout (in units):
 *
 *   SYNC      1010 1010 1111 00        alternating pulses let the receiver learn
 *                                      brightness levels and the bit period T,
 *                                      the long 4-unit pulse marks "go".
 *   COUNT     frame(n) frame(~n)       number of characters, sent with its
 *                                      bitwise complement as a check.
 *   SPACER    1111 00                  re-sync pulse.
 *   CHARS     frame(c) x n             one frame per character.
 *   SPACER    1111 00                  re-sync pulse.
 *   COUNT     frame(n) frame(~n)       number of characters again.
 *   END       00
 *
 * A frame is 11 units, like a serial port byte:
 *   start(1)  7 data bits (LSB first)  odd parity  stop(0) stop(0)
 *
 * The receiver re-locks its timing on every frame's start pulse, so a missed
 * or garbled character only costs that character (shown as "_") and decoding
 * carries on with the next one. If the first count is lost, the receiver finds
 * the closing spacer + count instead.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LightCodec = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SPEEDS = [70, 100, 150, 200, 300, 500];
  const C_TEST_MIN = 300; // a speed test always starts at a preset at least this slow // ms per unit the sender can use
  const MAX_LEN = 127;
  const FRAME = 11;
  const MARK = [1, 1, 1, 1, 0, 0];
  const PREAMBLE = [1, 0, 1, 0, 1, 0, 1, 0].concat(MARK);

  /** Keep only what 7-bit frames can carry: printable ASCII and newline. */
  function sanitize(text) {
    let out = '';
    for (const ch of String(text).replace(/\r\n?/g, '\n')) {
      if (out.length >= MAX_LEN) break;
      const c = ch.codePointAt(0);
      out += c === 10 || (c >= 32 && c <= 126) ? ch : '?';
    }
    return out;
  }

  function parity(v) {
    let ones = 0;
    for (let i = 0; i < 7; i++) ones += (v >> i) & 1;
    return ones % 2 === 0 ? 1 : 0; // odd parity over data + parity bit
  }

  function frameBits(v) {
    const b = [1];
    for (let i = 0; i < 7; i++) b.push((v >> i) & 1);
    b.push(parity(v), 0, 0);
    return b;
  }

  /** Text -> array of units (0/1), plus where each character's frame starts. */
  function encode(text) {
    const s = sanitize(text);
    const n = s.length;
    const bits = PREAMBLE.slice();
    const add = (arr) => { for (const x of arr) bits.push(x); };
    add(frameBits(n));
    add(frameBits(~n & 127));
    add(MARK);
    const charStart = [];
    for (let i = 0; i < n; i++) {
      charStart.push(bits.length);
      add(frameBits(s.charCodeAt(i)));
    }
    const dataEnd = bits.length;
    add(MARK);
    add(frameBits(n));
    add(frameBits(~n & 127));
    add([0, 0]);
    return { text: s, bits, charStart, dataStart: PREAMBLE.length + 2 * FRAME + MARK.length, dataEnd };
  }

  /** Units -> runs of equal level: [{level, start, len}] (start/len in units). */
  function toRuns(bits) {
    const runs = [];
    for (let i = 0; i < bits.length; i++) {
      const last = runs[runs.length - 1];
      if (last && last.level === bits[i]) last.len++;
      else runs.push({ level: bits[i], start: i, len: 1 });
    }
    return runs;
  }

  function unitsFor(n) {
    return PREAMBLE.length + 2 * FRAME + MARK.length + n * FRAME + MARK.length + 2 * FRAME + 2;
  }

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  /**
   * Receiver: feed it brightness samples with push(timeMs, brightness).
   * Events (opts.onEvent):
   *   {type:'sync', T}                         a transmission started
   *   {type:'progress', text, n, got, T}       live partial result
   *   {type:'message', text, n, errors, ...}   final result
   */
  class Receiver {
    constructor(opts = {}) {
      this.onEvent = opts.onEvent || function () {};
      this.minContrast = opts.minContrast != null ? opts.minContrast : 10;
      this.windowMs = opts.windowMs || 8000;
      this.paused = false;
      this.reset();
    }

    reset() {
      this.hist = [];
      this.sampleT = [];
      this.edges = [];
      this.lvl = 0;
      this.lastT = null;
      this.lastY = null;
      this.lo = 0; this.hi = 0; this.thr = 0; this.contrast = 0;
      this.rx = null;
      this.cands = [];
      this.lastKey = '';
      this.stats = this.stats || { edges: 0, lastOn: 0, lastOff: 0, lastEdgeT: 0, syncs: 0 };
    }

    setPaused(p) {
      if (p) { this.rx = null; this.cands = []; } // our own light would corrupt it anyway
      this.paused = p;
      if (!p) this.reset();
    }

    get receiving() { return !!this.rx; }

    push(t, y) {
      if (this.paused) return;
      // Adaptive threshold from the recent brightness range.
      const h = this.hist;
      h.push({ t, y });
      while (h.length && h[0].t < t - this.windowMs) h.shift();
      const ys = h.map((p) => p.y).sort((a, b) => a - b);
      this.lo = ys[Math.floor(ys.length * 0.1)];
      this.hi = ys[Math.max(0, ys.length - 2)];
      this.contrast = this.hi - this.lo;
      this.thr = (this.hi + this.lo) / 2;

      let lvl;
      if (this.contrast < this.minContrast) lvl = 0;
      else {
        const hy = this.contrast * 0.12; // hysteresis
        lvl = this.lvl ? (y < this.thr - hy ? 0 : 1) : (y > this.thr + hy ? 1 : 0);
      }
      if (lvl !== this.lvl && this.lastT !== null) {
        let te = (this.lastT + t) / 2;
        if (y !== this.lastY) {
          const f = (this.thr - this.lastY) / (y - this.lastY);
          if (f >= 0 && f <= 1) te = this.lastT + f * (t - this.lastT);
        }
        this.lvl = lvl;
        this.addEdge(te, lvl === 1);
      }
      this.lvl = lvl;
      this.lastT = t;
      this.lastY = y;
      this.sampleT.push(t);

      if (this.rx) this.update(t);
      else {
        const cut = t - 30000;
        while (this.sampleT.length && this.sampleT[0] < cut) this.sampleT.shift();
        while (this.edges.length && this.edges[0].t < cut) this.edges.shift();
      }
    }

    addEdge(t, rising) {
      const e = { t, r: rising };
      // Stats for the on-screen diagnostics.
      const prev = this.edges[this.edges.length - 1];
      this.stats.edges++;
      this.stats.lastEdgeT = t;
      if (prev && prev.r && !rising) this.stats.lastOn = t - prev.t;
      if (prev && !prev.r && rising) this.stats.lastOff = t - prev.t;
      this.edges.push(e);
      if (this.rx) {
        this.rxAddEdge(e, this.rx);
        for (const c of this.cands) this.rxAddEdge(e, c);
        // If the count didn't decode we may have locked onto noise, so keep
        // looking for another sync. It only takes over if its count decodes.
        if (!rising && !this.rx.hdrGood) this.detect();
      } else if (!rising) this.detect();
    }

    rxAddEdge(e, rx) {
      let t = e.r ? e.t : e.t - rx.bias; // undo the light's on/off lag
      const last = rx.edges[rx.edges.length - 1];
      if (last && t < last.t) t = last.t;
      rx.edges.push({ t, r: e.r });
    }

    /** Called on each falling edge while idle: is this the end of a sync pattern? */
    detect() {
      if (!this.detectFull() && !this.detectAgreed() && !(this.rx && this.rx.late)) this.detectLate();
    }

    /**
     * Joining late: the sync and the count went by before we were watching.
     * Look for four letter frames in a row (a start pulse every 11 units, odd
     * parity, dark stop units, printable letters) at one of the speeds the
     * sender can use, and decode from there. The closing count then tells
     * how many letters were missed at the start.
     */
    detectLate() {
      const E = this.edges;
      const k = E.length - 1;
      if (k < 8) return false;
      const now = E[k].t;
      if (this.lateCheckedAt && now - this.lateCheckedAt < 150) return false; // cheap enough, but not on every flicker
      this.lateCheckedAt = now;
      const speeds = [...new Set([...(this.extraSpeeds || []), ...SPEEDS])];
      const biases = [...new Set([this.lastBias != null ? this.lastBias : 60, 0, 60, 140])];
      const N = 4;
      // Called while locked only when that lock's count didn't decode: it may
      // be a false sync in the middle of a message. Four good letters off its
      // letter grid then win; letters on its grid just confirm it.
      let grid = null;
      if (this.rx) {
        const r = this.decode(now);
        if (r.charStart == null) return false;
        grid = { start: r.charStart, T: this.rx.T };
      }
      for (const T of speeds) {
        const span = N * FRAME * T;
        for (let i = k; i >= 0; i--) {
          const r = E[i];
          if (r.t + span > now) continue;
          if (r.t + span < now - FRAME * T) break;
          if (!r.r) continue;
          // We must have been watching before this start pulse: right after the
          // camera starts the brightness levels aren't settled yet.
          if (!this.sampleT.length || this.sampleT[0] > r.t - 2 * T) continue;
          if (grid && grid.T === T) {
            const u = (r.t - grid.start) / (FRAME * T);
            if (Math.abs(u - Math.round(u)) < 0.1) continue;
          }
          for (const bias of biases) {
            const ctx = { A: r.t, T, bias, edges: [], hdrBad: false, hdrGood: true, late: true };
            for (let j = i; j <= k; j++) this.rxAddEdge(E[j], ctx);
            const keep = this.rx;
            this.rx = ctx;
            let pos = r.t, good = 0;
            for (let f = 0; f < N; f++) {
              const fr = this.frame(pos, now, T);
              if (fr.pending || !fr.ok || !(fr.v === 10 || (fr.v >= 32 && fr.v <= 126))) break;
              good++;
              pos = fr.next;
            }
            this.rx = keep;
            if (good === N) {
              this.rx = ctx;
              this.cands = [];
              this.lastBias = bias;
              this.stats.syncs++;
              this.lastKey = '';
              this.onEvent({ type: 'sync', T, late: true });
              return true;
            }
          }
        }
      }
      return false;
    }

    /** Snap a measured unit to the speed the sender must be using, or null. */
    snapT(T, presets = true) {
      const near = (list, tol) => {
        let best = null;
        for (const s of list) if (Math.abs(T - s) / s < tol && (best == null || Math.abs(T - s) < Math.abs(T - best))) best = s;
        return best;
      };
      const extra = near(this.extraSpeeds || [], 0.3);
      const preset = presets ? near(SPEEDS, 0.25) : null;
      // An agreed speed from a speed test is what the other phone now uses, and
      // a fast measurement can't reliably tell it from a nearby preset, so it
      // wins. Only the slow presets a speed test starts at (300 and 500 ms)
      // keep their own place when they are nearer.
      if (extra != null && (preset == null || preset < C_TEST_MIN || Math.abs(T - extra) <= Math.abs(T - preset))) return extra;
      return preset;
    }

    // At fast speeds the light's on/off lag can be longer than a bit, which
    // stretches pulses by a fixed number of milliseconds: allow for that.
    static onOk(o, T) { return o >= 0.25 * T && o <= 1.9 * T + 160; }
    static longOk(o, T) { return o >= 2.8 * T && o <= 5.5 * T + 160; }

    /** short pulse, short pulse (maybe one more before), long pulse */
    detectFull() {
      const E = this.edges;
      const k = E.length - 1;
      if (k < 5) return false;
      for (let j = 0; j < 6; j++) if (E[k - 5 + j].r !== (j % 2 === 0)) return false;
      const r3 = E[k - 5].t, r4 = E[k - 3].t, r5 = E[k - 1].t;
      let T = (r5 - r3) / 4;
      let first = k - 5;
      if (k >= 7 && E[k - 7].r && !E[k - 6].r) {
        const T3 = (r5 - E[k - 7].t) / 6;
        const d = r3 - E[k - 7].t, o = E[k - 6].t - E[k - 7].t;
        if (d >= 1.5 * T3 && d <= 2.5 * T3 && Receiver.onOk(o, T3)) { T = T3; first = k - 7; }
      }
      for (const d of [r4 - r3, r5 - r4]) if (d < 1.5 * T || d > 2.5 * T) return false;
      const ons = [E[k - 4].t - r3, E[k - 2].t - r4];
      for (const o of ons) if (!Receiver.onOk(o, T)) return false;
      const longOn = E[k].t - r5;
      if (!Receiver.longOk(longOn, T)) return false;
      const snap = this.snapT(T);
      if (!snap) return false;
      this.lock(snap, (ons[0] + ons[1] + (longOn - 3 * snap)) / 3 - snap, r5, first, k);
      return true;
    }

    /**
     * Fast agreed speeds only: the short gaps between the first sync pulses
     * can blur together on a slow camera, so one short pulse plus the long
     * pulse is enough when it fits the agreed speed. The count check (sent
     * twice, the second inverted) still guards against false locks.
     */
    detectAgreed() {
      if (!this.extraSpeeds || !this.extraSpeeds.length) return false;
      const E = this.edges;
      const k = E.length - 1;
      if (k < 3 || !E[k - 3].r || E[k - 2].r || !E[k - 1].r || E[k].r) return false;
      const r4 = E[k - 3].t, r5 = E[k - 1].t;
      const T = this.snapT((r5 - r4) / 2, false);
      if (!T) return false;
      const on = E[k - 2].t - r4, longOn = E[k].t - r5;
      if (!Receiver.onOk(on, T) || !Receiver.longOk(longOn, T)) return false;
      this.lock(T, (on + (longOn - 3 * T)) / 2 - T, r5, k - 3, k);
      return true;
    }

    lock(T, rawBias, A, first, k) {
      const E = this.edges;
      // The light's on/off lag is a property of the phones, not of the speed, so
      // at fast speeds it can be longer than a whole bit: don't clamp it to T.
      const lim = Math.max(0.4 * T, 200);
      const bias = clamp(rawBias, -lim, lim);
      this.lastBias = bias;
      const ctx = { A, T, bias, edges: [], hdrBad: false, hdrGood: false };
      for (let i = first; i <= k; i++) this.rxAddEdge(E[i], ctx);
      if (this.rx) {
        this.cands.push(ctx);
        if (this.cands.length > 3) this.cands.shift();
        return;
      }
      this.rx = ctx;
      this.stats.syncs++;
      this.lastKey = '';
      this.onEvent({ type: 'sync', T });
    }

    // ---- decoding helpers (all times in ms, on the bias-corrected edge list) ----

    edgeIndexAtOrBefore(t) {
      const E = this.rx.edges;
      let lo = 0, hi = E.length - 1, ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (E[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return ans;
    }

    findRising(t, tol) {
      const E = this.rx.edges;
      const i0 = this.edgeIndexAtOrBefore(t);
      let best = null;
      for (let i = Math.max(0, i0 - 3); i < E.length && i <= i0 + 4; i++) {
        const e = E[i];
        if (!e.r) continue;
        const d = Math.abs(e.t - t);
        if (d <= tol && (!best || d < Math.abs(best.t - t))) best = e;
      }
      return best;
    }

    known(a, b) {
      const S = this.sampleT, m = 0.35 * this.rx.T;
      let lo = 0, hi = S.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (S[mid] < a - m) lo = mid + 1; else hi = mid; }
      return lo < S.length && S[lo] <= b + m;
    }

    onFraction(a, b) {
      const E = this.rx.edges;
      let i = this.edgeIndexAtOrBefore(a);
      let lvl = i >= 0 ? (E[i].r ? 1 : 0) : 0;
      let t = a, on = 0;
      for (i = i + 1; i < E.length && E[i].t < b; i++) {
        if (lvl) on += E[i].t - t;
        t = E[i].t;
        lvl = E[i].r ? 1 : 0;
      }
      if (lvl) on += b - t;
      return on / (b - a);
    }

    bitAt(s, i, T = this.rx.T) {
      const a = s + (i + 0.08) * T, b = s + (i + 0.92) * T;
      if (!this.known(a, b)) return null;
      return this.onFraction(a, b) >= 0.5 ? 1 : 0;
    }

    frame(pos, tEnd, T = this.rx.T) {
      if (tEnd < pos + 12 * T) return { pending: true };
      const e = this.findRising(pos, 0.9 * T);
      if (!e) return { ok: false, missed: true, next: pos + FRAME * T };
      const s = (e.t + pos) / 2; // blend measured and predicted start: halves timing jitter
      let ok = this.bitAt(s, 0, T) === 1;
      let v = 0, ones = 0;
      for (let i = 0; i < 8; i++) {
        const b = this.bitAt(s, 1 + i, T);
        if (b === null) { ok = false; continue; }
        if (i < 7) v |= b << i;
        ones += b;
      }
      if (this.bitAt(s, 9, T) !== 0 || this.bitAt(s, 10, T) !== 0) ok = false;
      if (ones % 2 !== 1) ok = false;
      return { ok, v, next: s + FRAME * T };
    }

    mark(pos, tEnd) {
      const T = this.rx.T;
      if (tEnd < pos + 7 * T) return { pending: true };
      const e = this.findRising(pos, 0.9 * T);
      if (!e) return { ok: false, next: pos + 6 * T };
      const s = (e.t + pos) / 2;
      const ok = [0, 1, 2, 3].every((i) => this.bitAt(s, i) === 1) &&
        this.bitAt(s, 4) === 0 && this.bitAt(s, 5) === 0;
      return { ok, next: s + 6 * T };
    }

    trailer(pos, tEnd) {
      const sp = this.mark(pos, tEnd);
      if (sp.pending) return { pending: true };
      const a = this.frame(sp.next, tEnd);
      if (a.pending) return { pending: true };
      const b = this.frame(a.next, tEnd);
      if (b.pending) return { pending: true };
      return { ok: a.ok && b.ok && (a.v ^ b.v) === 127, v: a.v, markOk: sp.ok, end: b.next, a, b };
    }

    /** Decode everything received so far (re-run from scratch each time; it's cheap). */
    decode(tEnd) {
      const rx = this.rx, T = rx.T;
      const res = { T, n: null, hdrOk: false, chars: [], bad: [], why: [], done: false, trailer: null, charStart: null };
      const push = (f) => {
        const good = f.ok && (f.v === 10 || (f.v >= 32 && f.v <= 126));
        res.chars.push(good ? String.fromCharCode(f.v) : '_');
        res.bad.push(!good);
        // 'missed': no start pulse where one was expected; 'garbled': pulse seen, bits wrong
        res.why.push(good ? 'ok' : f.missed ? 'missed' : 'garbled');
      };
      if (rx.late) return this.decodeLate(tEnd, res);
      const h1 = this.frame(rx.A + 6 * T, tEnd);
      if (h1.pending) return res;
      const h2 = this.frame(h1.next, tEnd);
      if (h2.pending) return res;
      if (h1.ok && h2.ok && (h1.v ^ h2.v) === 127) { res.n = h1.v; res.hdrOk = true; }
      rx.hdrBad = !res.hdrOk;
      rx.hdrGood = res.hdrOk;
      const sp = this.mark(h2.next, tEnd);
      if (sp.pending) return res;
      let pos = sp.next;
      res.charStart = pos;

      // Letters. With a good count we know how many; without one, after each
      // letter check whether the closing spacer + count follows.
      let n = res.hdrOk ? res.n : null;
      const letterT = (i) => (res.speedTest ? speedTestT(T, i) : T);
      const plan = (from, p) => { // predicted starts of letters not decoded yet
        if (n == null) return;
        for (let j = from; j < n; j++) { res.starts.push(p); p += FRAME * letterT(j); }
        res.expectedEnd = p + (6 + 2 * FRAME + 2) * T;
      };
      res.starts = [];
      for (let i = 0; n == null ? i <= MAX_LEN : i < n; i++) {
        if (n == null) {
          const tr = this.trailer(pos, tEnd);
          if (!tr.pending && tr.ok && tr.markOk && tr.v === i) {
            res.n = i; res.trailer = tr; res.done = true;
            return res;
          }
        }
        // Speed test: 26 letters starting "AB", then each letter faster.
        // (Also recognised when the count was lost.)
        if (i === 2 && (n === 26 || n == null) && res.chars[0] === 'A' && res.chars[1] === 'B') {
          const fast = this.frame(pos, tEnd, speedTestT(T, 2));
          if (fast.pending) { plan(i, pos); return res; }
          if (fast.ok && fast.v === 67) res.speedTest = true;
          else if (n === 26) {
            const slow = this.frame(pos, tEnd, T);
            if (slow.pending) { plan(i, pos); return res; }
            res.speedTest = !(slow.ok && slow.v >= 32 && slow.v <= 126);
          }
          if (res.speedTest) { n = 26; res.n = 26; }
        }
        const f = this.frame(pos, tEnd, letterT(i));
        if (f.pending) { plan(i, pos); return res; }
        res.starts.push(pos);
        push(f);
        pos = f.next;
      }
      if (n == null) return res;
      res.expectedEnd = pos + (6 + 2 * FRAME + 2) * T;
      const tr = this.trailer(pos, tEnd);
      if (tr.pending) return res;
      res.trailer = tr;
      res.done = true;
      return res;
    }

    /** Joined mid-message: letters from rx.A on, until the closing spacer and count. */
    decodeLate(tEnd, res) {
      const T = this.rx.T;
      res.late = true;
      res.charStart = this.rx.A;
      res.starts = [];
      let pos = this.rx.A;
      const letters = [];
      for (let i = 0; i <= MAX_LEN; i++) {
        const tr = this.trailer(pos, tEnd);
        let count = null;
        if (!tr.pending && tr.markOk && i > 0) {
          if (tr.ok) count = tr.v;
          else if (tr.a.ok || tr.b.ok) {
            // One of the two count frames is readable: trust it only if the
            // light then stays dark, as it does after a message.
            const quietTill = tr.end + 8 * T;
            const E = this.rx.edges;
            if (tEnd >= quietTill && !E.some((e) => e.r && e.t > tr.end - 0.5 * T && e.t < quietTill)) {
              count = tr.a.ok ? tr.a.v : 127 ^ tr.b.v;
            } else if (tEnd < quietTill) return res; // wait and see
          }
        }
        if (count != null && count >= i) {
          tr.v = count;
          // The closing count says how many letters there were: the ones we
          // missed at the start become "_".
          const missed = tr.v - i;
          res.missed = missed;
          res.n = tr.v;
          res.chars = Array(missed).fill('_').concat(res.chars);
          res.bad = Array(missed).fill(true).concat(res.bad);
          res.why = Array(missed).fill('missed').concat(res.why);
          res.trailer = tr;
          res.done = true;
          return res;
        }
        const f = this.frame(pos, tEnd, T);
        if (f.pending) return res;
        res.starts.push(pos);
        const good = f.ok && (f.v === 10 || (f.v >= 32 && f.v <= 126));
        res.chars.push(good ? String.fromCharCode(f.v) : '_');
        res.bad.push(!good);
        res.why.push(good ? 'ok' : f.missed ? 'missed' : 'garbled');
        pos = f.next;
      }
      return res;
    }

    update(now) {
      // Rival syncs found while the current count was unreadable.
      const main = this.rx;
      for (const c of this.cands.slice()) {
        this.rx = c;
        const r = this.decode(now);
        this.rx = main;
        if (r.charStart == null && !c.hdrBad) continue; // count not in yet
        this.cands.splice(this.cands.indexOf(c), 1);
        if (r.hdrOk) {
          this.rx = c; this.cands = []; this.lastKey = '';
          this.onEvent({ type: 'sync', T: c.T, restart: true });
          break;
        }
      }
      const rx = this.rx, T = rx.T;
      const res = this.decode(now);
      const lastEdge = rx.edges.length ? rx.edges[rx.edges.length - 1].t : rx.A;
      // With a good count we know when the message should end, so a long
      // blackout mid-message doesn't cut it short. Without one, stop after
      // a long silence.
      const silent = res.expectedEnd != null
        ? now > res.expectedEnd + 2 * T
        : now - lastEdge > Math.max(25 * T, 5000);
      const tooLong = now - rx.A > unitsFor(MAX_LEN) * T + 5000;
      if (res.done || silent || tooLong) { this.finish(res); return; }
      const text = res.chars.join('');
      // Which letter is on its way right now (for the speed test display).
      let current = -1;
      if (res.starts) for (let j = 0; j < res.starts.length; j++) if (res.starts[j] <= now) current = j;
      const key = res.n + '|' + text + '|' + !!res.speedTest + '|' + current;
      if (key !== this.lastKey) {
        this.lastKey = key;
        this.onEvent({ type: 'progress', text, n: res.hdrOk ? res.n : null, got: res.chars.length, T,
          speedTest: !!res.speedTest, current, why: res.why.slice(), late: !!res.late });
      }
    }

    finish(res) {
      const rx = this.rx, T = rx.T;
      let chars = res.chars.slice(), bad = res.bad.slice();
      let n = res.n;
      if (res.hdrOk || res.speedTest) {
        while (chars.length < n) { chars.push('_'); bad.push(true); }
      } else if (!res.done) {
        // Neither count was read: guess the length from where the light stopped.
        const rs = rx.edges.filter((e) => e.r);
        const last = rs[rs.length - 1];
        let est = 0;
        if (res.charStart != null && last) est = Math.floor((last.t - res.charStart - 17 * T) / (FRAME * T));
        est = clamp(est, 0, chars.length);
        chars = chars.slice(0, est); bad = bad.slice(0, est); n = est;
      }
      const errors = bad.filter(Boolean).length;
      const trailerOk = !!(res.trailer && res.trailer.ok);
      this.onEvent({
        type: 'message',
        text: chars.join(''),
        n,
        errors,
        T,
        countOk: res.hdrOk,
        endCountOk: trailerOk,
        countMismatch: res.hdrOk && trailerOk && res.trailer.v !== res.n,
        complete: res.done,
        expectedEnd: res.expectedEnd,
        speedTest: !!res.speedTest,
        late: !!res.late,
        missedStart: res.late ? (res.done ? res.missed : null) : 0,
        why: res.why.slice(),
        unreadable: chars.length === 0 || errors > chars.length / 2,
      });
      this.rx = null;
      this.cands = [];
      this.edges = [];
      this.lastKey = '';
    }
  }

  /**
   * Speed test: the text "ABC...Z". A and B go at the normal speed T0, then
   * each letter from C on is a bit faster, ending at SPEEDTEST_END ms per bit.
   */
  const SPEEDTEST_TEXT = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const SPEEDTEST_T0 = 300;
  const SPEEDTEST_END = 30;
  function speedTestT(T0, i) {
    if (i < 2) return T0;
    return T0 * Math.pow(SPEEDTEST_END / T0, (i - 1) / 24);
  }
  /**
   * The speed both phones agree on after a speed test, from the reply letter's
   * index: rounded down to a preset (the fastest preset that is no faster).
   */
  function agreedSpeed(T0, i) {
    const T = speedTestT(T0, i);
    return SPEEDS.find((s) => s >= T - 0.5) || SPEEDS[SPEEDS.length - 1];
  }
  /** Seconds per letter (one 11-unit frame) at T ms per unit, for people. */
  const secsPerLetter = (T) => +(FRAME * T / 1000).toFixed(2);
  /** Letters per second for one letter frame at T ms per bit. */
  const lettersPerSecond = (T) => 1000 / (FRAME * T);

  /** On/off schedule in milliseconds: [{level, start, dur}], plus per-letter start times. */
  function timeline(text, T, speedTest) {
    const enc = encode(text);
    const runs = [];
    const letters = [];
    let t = 0;
    const put = (bits, Tb) => {
      for (const b of bits) {
        const last = runs[runs.length - 1];
        if (last && last.level === b) last.dur += Tb;
        else runs.push({ level: b, start: t, dur: Tb });
        t += Tb;
      }
    };
    put(enc.bits.slice(0, enc.dataStart), T);
    enc.charStart.forEach((st, i) => {
      const Ti = speedTest ? speedTestT(T, i) : T;
      letters.push({ start: t, T: Ti, ch: enc.text[i] });
      put(enc.bits.slice(st, st + FRAME), Ti);
    });
    const tailStart = t;
    put(enc.bits.slice(enc.dataEnd), T);
    return { text: enc.text, runs, letters, tailStart, total: t };
  }

  return { SPEEDS, MAX_LEN, FRAME, sanitize, encode, toRuns, unitsFor, Receiver,
    SPEEDTEST_TEXT, SPEEDTEST_T0, speedTestT, agreedSpeed, secsPerLetter, lettersPerSecond, timeline };
});
