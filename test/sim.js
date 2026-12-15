// Simulates a flash + camera link and checks the decoder.  Run: node test/sim.js
'use strict';
const C = require('../lightcodec.js');

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

function simulate(text, o = {}) {
  const r = rng(o.seed || 1);
  const gauss = () => { let u = 0; for (let i = 0; i < 6; i++) u += r(); return u - 3; };
  const T = o.T || 200;
  const enc = C.encode(text);
  const tl0 = C.timeline(text, T, !!o.speedTest);
  const runs = tl0.runs.map((r) => ({ level: r.level, start: r.start / T }));
  const t0 = 3000;
  // Light timeline with on/off lag and jitter (like a phone torch).
  const tl = [];
  for (const run of runs) {
    const lag = run.level ? (o.onLag ?? 80) : (o.offLag ?? 140);
    tl.push({ t: t0 + run.start * T + lag + gauss() * (o.lagJitter ?? 15), on: run.level });
  }
  const end = t0 + tl0.total + 6000;
  const isOn = (t) => { let on = 0; for (const e of tl) { if (e.t <= t) on = e.on; else break; } return on; };
  const occluded = (t) => (o.occlude || []).some(([a, b]) => t >= t0 + a && t < t0 + b);

  const events = [];
  const rx = new C.Receiver({ onEvent: (e) => events.push(e) });
  if (o.extraSpeeds) rx.extraSpeeds = o.extraSpeeds;
  const fps = o.fps || 30;
  let t = o.startAt != null ? t0 + o.startAt : 0;
  while (t < end) {
    t += 1000 / fps + gauss() * 2;
    if (o.drop && r() < o.drop) continue;
    // exposure integrates the last 20 ms
    let f = 0; for (let k = 0; k < 5; k++) f += isOn(t - k * 5); f /= 5;
    if (occluded(t)) f = 0;
    const y = (o.ambient ?? 40) + (o.flash ?? 150) * f + gauss() * (o.noise ?? 4);
    rx.push(t, y);
  }
  return { enc, events, msgs: events.filter((e) => e.type === 'message') };
}

module.exports = { simulate };
if (require.main === module) main();

function main() {
let fails = 0;
function check(name, text, opts, expect) {
  const { enc, msgs } = simulate(text, opts);
  const got = msgs.map((m) => m.text);
  const ok = expect(msgs, enc);
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}\n      sent: ${JSON.stringify(enc.text)}\n      got:  ${JSON.stringify(got)}` +
    (msgs[0] ? `  (errors ${msgs[0].errors}, count ${msgs[0].countOk ? 'ok' : 'lost'}, end count ${msgs[0].endCountOk ? 'ok' : 'lost'})` : ''));
}
const exact = (m, enc) => m.length === 1 && m[0].text === enc.text && m[0].errors === 0;
const T = 200, F = 11 * T;
const msg = 'Hello from the hill!';
const charAt = (i) => (14 + 22 + 6 + 11 * i) * T; // ms offset of char i's frame

check('clean, 200 ms', msg, { T }, exact);
check('agreed speed from a speed test, 130 ms (between presets)', msg, { T: 130, extraSpeeds: [130], onLag: 30, offLag: 40, fps: 60 }, exact);
check('agreed speed 115 ms, slow torch, 30 fps camera', msg, { T: 115, extraSpeeds: [115], fps: 30, seed: 2 }, (m, e) => m.length === 1 && m[0].text.length === e.text.length && m[0].errors <= 2);
check('preset 200 still read while an agreed speed is set', msg, { T: 200, extraSpeeds: [115] }, exact);
{
  const ok = C.agreedSpeed(300, 12) === 150 && C.agreedSpeed(300, 14) === 100 && C.agreedSpeed(300, 0) === 300 && C.agreedSpeed(300, 25) === 70;
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  agreed speed rounds down to a preset (M 104 -> 150, O 86 -> 100, A -> 300, Z -> 70)`);
}
const few = (m, e) => m.length === 1 && m[0].text.length === e.text.length && m[0].errors <= 2;
{
  // 100 ms is at the limit of a 30 fps camera: expect most, not all, to get through.
  let good = 0;
  for (let seed = 1; seed <= 10; seed++) if (few(simulate(msg, { T: 100, offLag: 100, seed }).msgs, { text: msg })) good++;
  const ok = good >= 7; if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  fast 100 ms: ${good}/10 runs received with at most 2 lost letters`);
}
check('clean, 500 ms', msg, { T: 500, seed: 3 }, exact);
check('15 fps camera, 200 ms', msg, { T, fps: 15, seed: 4 }, exact);
check('10% dropped frames', msg, { T, drop: 0.1, seed: 5 }, exact);
check('heavy, uneven, jittery lag (up to 2 lost letters ok)', msg, { T, onLag: 150, offLag: 260, lagJitter: 25, seed: 57 }, few);
check('weak signal, noisy', msg, { T, flash: 35, noise: 6, seed: 7 }, exact);
check('newlines and odd chars', 'line one\nline two é', { T }, (m, e) => exact(m, e) && e.text.endsWith('?'));
check('empty message', '', { T }, (m) => m.length === 1 && m[0].text === '' && m[0].errors === 0);
check('max length', 'x'.repeat(130), { T: 150, offLag: 110, seed: 8 }, exact);
check('blocked during char 3 (missing letter becomes _)', msg,
  { T, occlude: [[charAt(3) + 100, charAt(3) + F - 300]] },
  (m, e) => m.length === 1 && m[0].text === e.text.slice(0, 3) + '_' + e.text.slice(4));
check('blocked across chars 5-7', msg,
  { T, occlude: [[charAt(5) + 300, charAt(7) + 500]] },
  (m, e) => m.length === 1 && m[0].text.length === e.text.length && m[0].text.slice(0, 5) === e.text.slice(0, 5) &&
    m[0].text.slice(8) === e.text.slice(8) && m[0].text.slice(5, 8) === '___');
check('first count lost (uses end count)', msg,
  { T, occlude: [[14 * T + 300, 14 * T + 1500]] },
  (m, e) => m.length === 1 && m[0].text === e.text && !m[0].countOk && m[0].endCountOk);
check('end count lost', msg,
  { T, occlude: [[charAt(msg.length) + 7 * T, charAt(msg.length) + 30 * T]] },
  (m, e) => m.length === 1 && m[0].text === e.text && m[0].countOk);
check('both counts lost (length guessed)', msg,
  { T, occlude: [[14 * T + 300, 14 * T + 1500], [charAt(msg.length) + 7 * T, charAt(msg.length) + 18 * T]] },
  (m, e) => m.length === 1 && m[0].text.length === e.text.length);
check('sender stopped half-way', msg,
  { T, occlude: [[charAt(10), 1e9]] },
  (m, e) => m.length === 1 && m[0].text === e.text.slice(0, 10) + '_'.repeat(e.text.length - 10));
check('receiver started during sync', msg, { T, startAt: 300 }, exact);
check('receiver started mid-message: missed letters shown as _', msg, { T, startAt: charAt(4) },
  (m, e) => m.length === 1 && m[0].late && m[0].text.length === e.text.length && m[0].text.slice(8) === e.text.slice(8) && /^_{4,8}/.test(m[0].text));
check('receiver started mid-message, 100 ms', msg, { T: 100, onLag: 30, offLag: 40, fps: 60, startAt: (14 + 22 + 6 + 11 * 7) * 100 },
  (m, e) => m.length === 1 && m[0].late && m[0].text.length === e.text.length && m[0].text.slice(12) === e.text.slice(12));
check('receiver started mid-message, agreed 127 ms', msg, { T: 127, extraSpeeds: [127], startAt: (14 + 22 + 6 + 11 * 6) * 127 },
  (m, e) => m.length === 1 && m[0].late && m[0].text.length === e.text.length && m[0].text.slice(12) === e.text.slice(12));
check('noise only: nothing received', '', { T, noise: 25 }, (m) => m.length === 0 || m[0].unreadable);

for (const [name, o] of [['speed test, 30 fps', {}], ['speed test, 60 fps', { fps: 60 }], ['speed test, heavy lag', { onLag: 150, offLag: 260, lagJitter: 25 }]]) {
  const { msgs } = simulate(C.SPEEDTEST_TEXT, Object.assign({ T: C.SPEEDTEST_T0, speedTest: true }, o));
  const m = msgs[0];
  let run = 0;
  if (m) while (run < 26 && m.text[run] === C.SPEEDTEST_TEXT[run]) run++;
  const ok = msgs.length === 1 && m.speedTest && run >= 6;
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${m ? JSON.stringify(m.text) : 'nothing'}  (first ${run} letters right, ` +
    `last at ${run ? Math.round(C.speedTestT(C.SPEEDTEST_T0, run - 1)) : '-'} ms per bit)`);
}
{
  const { msgs } = simulate(C.SPEEDTEST_TEXT, { T: C.SPEEDTEST_T0, speedTest: true, occlude: [[14 * 300 + 300, 14 * 300 + 1500]] });
  const ok = msgs.length === 1 && msgs[0].speedTest && msgs[0].text.startsWith('ABCDEFGH');
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  speed test with its count lost is still recognised`);
}
// a normal 26-letter message starting with AB must not be taken for a speed test
check('normal message that starts with AB', 'ABOUT TIME WE MET UP AGAIN!'.slice(0, 26), { T }, (m, e) => exact(m, e) && !m[0].speedTest);

console.log(fails ? `\n${fails} failed` : '\nall passed');
process.exit(fails ? 1 : 0);
}
