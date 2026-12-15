/* Light Chat: camera, flash, chat UI. The encoding lives in lightcodec.js. */
(() => {
  'use strict';
  const C = window.LightCodec;
  const $ = (s) => document.querySelector(s);

  // ---------- settings ----------
  const DEFAULTS = { speed: 200, target: 0.22, sens: 12, speedMode: 'auto', useScreen: false, keepAwake: true, sound: true, vibrate: true, strict: false, showDetails: false, recvSpeed: 'auto', fastCam: true, shutter: 250, deviceId: '', zoom: null, exposure: null };
  const settings = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('lightchat.settings') || '{}'));
  // Tunnel vision is for the moment (tapping the preview toggles it), so every
  // visit starts with it off, whatever was saved before.
  settings.strict = false;
  // Older versions kept agreed speeds separately; they are dropdown values now.
  if (settings.linkSend || settings.linkRecv || settings.speedMode === 'tested') {
    const down = (T) => C.SPEEDS.find((s) => s >= T) || 500;
    if (settings.speedMode === 'tested' && settings.linkSend) { settings.speedMode = 'manual'; settings.speed = down(settings.linkSend.T); }
    if (settings.speedMode === 'tested') settings.speedMode = 'auto';
    if (settings.linkRecv) settings.recvSpeed = down(settings.linkRecv.T);
    if (settings.linkSend) settings.optimized = true;
    delete settings.linkSend; delete settings.linkRecv;
    localStorage.setItem('lightchat.settings', JSON.stringify(settings));
  }
  // Sending speed: "auto" is 200 ms per bit by day (9:00 to 16:00), 300 ms per bit
  // otherwise, when it's dark and cameras get slower.
  const DAY_SPEED = 200, NIGHT_SPEED = 300;
  const isDaytime = () => { const h = new Date().getHours(); return h >= 9 && h < 16; };
  function speedNow() {
    return settings.speedMode === 'auto' ? (isDaytime() ? DAY_SPEED : NIGHT_SPEED) : +settings.speed;
  }
  const save = () => localStorage.setItem('lightchat.settings', JSON.stringify(settings));

  // ---------- state ----------
  let stream = null, track = null, caps = {};
  let torchOK = false;
  let sending = null;
  const queue = [];
  let wakeLock = null;
  let incoming = null; // live bubble for the message being received
  const scopeBuf = [];

  const video = $('#video');
  // Three receivers watch three brightness signals at once:
  //   center:   brightest pixels inside the centre square
  //   wideTop:  brightest pixels anywhere in the picture
  //   wideMean: overall brightness of the whole picture
  // Whichever locks on to a start signal first is followed until its message ends.
  // In strict mode ("Tunnel vision" in Settings) only the centre square is used.
  const SOURCES = ['center', 'wideTop', 'wideMean'];
  const rxs = {};
  for (const src of SOURCES) rxs[src] = new C.Receiver({ minContrast: settings.sens, onEvent: (e) => route(src, e) });
  let activeSrc = null, shownSrc = 'center';
  const ignoring = new Set();
  function route(src, e) {
    if (e.type === 'sync' && !e.restart) {
      if (activeSrc && activeSrc !== src) { ignoring.add(src); return; }
      activeSrc = src; shownSrc = src;
    }
    if (ignoring.has(src)) { if (e.type === 'message') ignoring.delete(src); return; }
    if (activeSrc && src !== activeSrc) return;
    if (e.type === 'message') activeSrc = null;
    onRxEvent(e);
  }
  const usedSources = () => (settings.strict ? ['center'] : SOURCES);
  const receiver = {
    get shown() { return rxs[settings.strict ? 'center' : shownSrc]; },
    get receiving() { return SOURCES.some((s) => rxs[s].receiving); },
    get stats() { return this.shown.stats; },
    get contrast() { return this.shown.contrast; },
    get lvl() { return this.shown.lvl; },
    get thr() { return this.shown.thr; },
    get minContrast() { return rxs.center.minContrast; },
    set minContrast(v) { for (const s of SOURCES) rxs[s].minContrast = v; },
    setPaused(p) {
      for (const s of SOURCES) rxs[s].setPaused(p);
      activeSrc = null; ignoring.clear();
    },
    push(t, ys) {
      for (const s of usedSources()) rxs[s].push(t, ys[s]);
      if (!activeSrc && !settings.strict) {
        // Show the signal that is blinking the most.
        let best = 'center', bestScore = 0;
        for (const s of SOURCES) {
          const r = rxs[s];
          const recent = t - r.stats.lastEdgeT < 4000 && r.contrast >= r.minContrast;
          const score = recent ? r.contrast : 0;
          if (score > bestScore) { best = s; bestScore = score; }
        }
        shownSrc = best;
      }
    },
  };

  // =====================================================================
  // Landing / start
  // =====================================================================
  $('#startBtn').addEventListener('click', async () => {
    const btn = $('#startBtn'), err = $('#startError');
    err.hidden = true;
    btn.disabled = true;
    btn.textContent = 'Asking for camera…';
    try {
      if (!window.isSecureContext) throw new Error('This page must be opened over https:// for the camera to work.');
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('This browser does not support camera access.');
      await openCamera(settings.deviceId);
      $('#landing').hidden = true;
      $('#chat').hidden = false;
      startSampling();
      requestAnimationFrame(drawScope);
      applyWakeLock();
      await announceCapabilities();
    } catch (e) {
      console.error(e);
      err.textContent = friendlyError(e);
      err.hidden = false;
      btn.disabled = false;
      btn.textContent = 'Start';
    }
  });

  function friendlyError(e) {
    if (e && e.name === 'NotAllowedError') return 'Camera permission was denied. Allow camera access for this site in your browser settings, then try again.';
    if (e && e.name === 'NotFoundError') return 'No camera was found on this device.';
    if (e && e.name === 'NotReadableError') return 'The camera is busy in another app. Close it and try again.';
    return (e && e.message) || String(e);
  }

  // =====================================================================
  // Camera + torch
  // =====================================================================
  async function openCamera(deviceId) {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    // We only look at a few thousand pixels, so ask for a small picture and as
    // many frames per second as the camera can give (zoom works independently).
    const v = { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 240 } };
    if (deviceId) v.deviceId = { exact: deviceId };
    else v.facingMode = { ideal: 'environment' };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: v, audio: false });
    } catch (e) {
      if (!deviceId) throw e;
      settings.deviceId = ''; save();
      return openCamera('');
    }
    track = stream.getVideoTracks()[0];
    video.srcObject = stream;
    await video.play().catch(() => {});
    caps = track.getCapabilities ? track.getCapabilities() : {};
    // Some Android phones report the torch only once the camera is running.
    if (!caps.torch) { await sleep(700); caps = track.getCapabilities ? track.getCapabilities() : {}; }
    torchOK = !!caps.torch;

    // Zoom all the way in by default.
    const zoomWrap = $('#zoomWrap'), zoom = $('#zoom');
    if (caps.zoom) {
      const z = caps.zoom;
      zoom.min = z.min; zoom.max = z.max; zoom.step = z.step || 0.1;
      if (settings.zoom == null || settings.zoom > z.max || settings.zoom < z.min) settings.zoom = z.max;
      zoom.value = settings.zoom;
      zoomWrap.hidden = false;
    } else zoomWrap.hidden = true;

    const ef = $('#exposureField'), ex = $('#exposure');
    if (caps.exposureCompensation) {
      const e = caps.exposureCompensation;
      ex.min = e.min; ex.max = e.max; ex.step = e.step || 0.1;
      if (settings.exposure == null || settings.exposure < e.min || settings.exposure > e.max) settings.exposure = 0;
      ex.value = settings.exposure;
      $('#exposureOut').textContent = (+settings.exposure).toFixed(1);
      ef.hidden = false;
    } else ef.hidden = true;

    // "Fast camera": a fixed short exposure keeps the frame rate up in the dark.
    manualExposure = !!(caps.exposureMode && caps.exposureMode.includes('manual') && caps.exposureTime);
    $('#fastCamNote').textContent = manualExposure
      ? '(short fixed exposure and a steady frame rate, so the camera stays fast in the dark)'
      : '(this phone doesn\'t let web pages set the exposure, so only a higher frame rate is requested)';
    $('#shutterField').hidden = !manualExposure || !settings.fastCam;
    // Exposure compensation only matters with automatic exposure.
    $('#exposureField').hidden = !caps.exposureCompensation || (manualExposure && settings.fastCam);

    await applyCamera(false);
    video.addEventListener('loadedmetadata', layoutViewfinder);
    layoutViewfinder();
    await fillCameraList();
  }

  let manualExposure = false;

  /** Every applyConstraints call replaces the previous one, so always send everything. */
  function cameraConstraints(torchOn) {
    const adv = [];
    const basic = { width: { ideal: 320 }, height: { ideal: 240 } };
    if (settings.fastCam) {
      // As many frames per second as the camera offers.
      const fr = caps.frameRate && caps.frameRate.max ? caps.frameRate.max : 240;
      basic.frameRate = { ideal: fr, min: Math.min(30, fr) };
      if (manualExposure) {
        // exposureTime is in units of 100 microseconds.
        const e = caps.exposureTime;
        const t = Math.max(e.min, Math.min(e.max, 10000 / settings.shutter));
        adv.push({ exposureMode: 'manual', exposureTime: t });
      }
    } else {
      basic.frameRate = { ideal: 30 };
      basic.width = { ideal: 1280 }; basic.height = { ideal: 720 };
      if (caps.exposureMode && caps.exposureMode.includes('continuous')) adv.push({ exposureMode: 'continuous' });
    }
    if (caps.zoom && settings.zoom != null) adv.push({ zoom: +settings.zoom });
    if (caps.exposureCompensation && settings.exposure != null) adv.push({ exposureCompensation: +settings.exposure });
    if (torchOK) adv.push({ torch: !!torchOn });
    return Object.assign(basic, { advanced: adv });
  }

  async function applyCamera(torchOn) {
    if (!track) return;
    try { await track.applyConstraints(cameraConstraints(torchOn)); }
    catch (e) {
      console.warn('applyConstraints failed', e);
      // A phone that refuses the frame-rate range: retry without it.
      try { const c = cameraConstraints(torchOn); delete c.frameRate; await track.applyConstraints(c); } catch (e2) { /* ignore */ }
    }
  }

  // Torch switching: never stack up calls; always move towards the latest wanted state.
  const torchLag = [];
  const median = (a) => { const b = a.slice().sort((x, y) => x - y); return b.length ? b[b.length >> 1] : 0; };
  let lightWanted = false, lightActual = false, lightBusy = false;
  function setLight(on) {
    lightWanted = on;
    if (useScreen()) { $('#flash').classList.toggle('on', on); return; }
    pumpTorch();
  }
  async function pumpTorch() {
    if (lightBusy) return;
    lightBusy = true;
    while (lightActual !== lightWanted) {
      const v = lightWanted;
      const t = performance.now();
      await applyCamera(v);
      // How long the phone takes to switch the torch (diagnostics).
      const lag = performance.now() - t;
      torchLag.push(lag); if (torchLag.length > 40) torchLag.shift();
      lightActual = v;
    }
    lightBusy = false;
  }
  // No controllable flash (e.g. iPhone): send by flashing the screen instead.
  const useScreen = () => settings.useScreen || !torchOK;
  const canSend = () => true;

  async function fillCameraList() {
    const sel = $('#camera');
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const current = track.getSettings ? track.getSettings().deviceId : '';
    sel.innerHTML = '';
    devs.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `Camera ${i + 1}`;
      if (d.deviceId === current) o.selected = true;
      sel.appendChild(o);
    });
  }

  function layoutViewfinder() {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return;
    $('#viewfinder').style.aspectRatio = `${vw} / ${vh}`;
    const side = Math.min(vw, vh) * settings.target;
    const r = $('#reticle');
    r.style.width = (side / vw * 100) + '%';
    r.style.height = (side / vh * 100) + '%';
  }

  async function announceCapabilities() {
    if (torchOK) {
      // Short blink so you can see the flash works.
      setLight(true); await sleep(250); setLight(false);
      sys('Camera and flash ready. Point your camera at the other phone. ' +
        'You can choose to send with the flash or the screen just above the message box.');
    } else {
      sys('This browser can\'t control the camera flash (iPhones can\'t), so your screen will be the light: ' +
        'when you send, turn the phone around so the screen faces the other person. A sound plays when it\'s done sending. ' +
        'To receive, point your camera at the other phone.', true);
    }
    updateComposer();
  }

  // =====================================================================
  // Receiving: sample brightness of the centre of each camera frame
  // =====================================================================
  const grab = document.createElement('canvas');
  grab.width = grab.height = 48;
  const gctx = grab.getContext('2d', { willReadFrequently: true });
  const hist = new Uint32Array(256);

  // Mean of the brightest `frac` of pixels in an RGBA buffer (+ overall mean).
  function brightness(d, frac) {
    hist.fill(0);
    let all = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
      hist[l]++; all += l;
    }
    const n = d.length / 4;
    const want = Math.max(1, Math.round(n * frac));
    let got = 0, sum = 0;
    for (let v = 255; v >= 0 && got < want; v--) {
      const take = Math.min(hist[v], want - got);
      got += take; sum += take * v;
    }
    return { top: sum / got, mean: all / n };
  }

  const wide = document.createElement('canvas');
  wide.width = 64; wide.height = 48;
  const wctx = wide.getContext('2d', { willReadFrequently: true });

  function measure() {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    const side = Math.max(4, Math.min(vw, vh) * settings.target);
    gctx.drawImage(video, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, 48, 48);
    // Average of the brightest 6% of pixels: a distant flash is a small dot.
    const ys = { center: brightness(gctx.getImageData(0, 0, 48, 48).data, 0.06).top };
    if (!settings.strict) {
      wctx.drawImage(video, 0, 0, vw, vh, 0, 0, 64, 48);
      const w = brightness(wctx.getImageData(0, 0, 64, 48).data, 0.02);
      ys.wideTop = w.top;
      ys.wideMean = w.mean;
    }
    return ys;
  }

  function onSample(t) {
    const ys = measure();
    if (ys == null) return;
    receiver.push(t, ys);
    const src = settings.strict ? 'center' : shownSrc;
    scopeBuf.push({ t, y: ys[src], ys, src, lvl: receiver.lvl, thr: receiver.thr, ok: receiver.contrast >= receiver.minContrast });
    while (scopeBuf.length && scopeBuf[0].t < t - 8000) scopeBuf.shift();
  }

  function startSampling() {
    if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
      const cb = (now, meta) => {
        let t = now;
        if (meta && meta.captureTime && Math.abs(meta.captureTime - performance.now()) < 1000) t = meta.captureTime;
        onSample(t);
        video.requestVideoFrameCallback(cb);
      };
      video.requestVideoFrameCallback(cb);
    } else {
      const loop = () => { onSample(performance.now()); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
    }
  }

  // A sync pattern can also come from flickering lamps or reflections, so the
  // "Incoming message" bubble only appears once the message proves real: its
  // letter count decodes, a letter comes through, or we joined halfway (which
  // already needed four good letters).
  let pendingSync = null;
  function showIncoming(e) {
    incoming = addMessage('in', '', e.late
        ? `joined a message halfway · ${fmtRate(e.T)} · the end count will tell how much was missed`
        : `syncing at ${fmtRate(e.T)} · first letter in a few seconds…`);
    incoming.bubble.innerHTML = '<span class="pending">Incoming message</span>';
    incoming.bubble.classList.add('typing');
    buzz();
  }
  function onRxEvent(e) {
    if (e.type === 'progress' && !e.speedTest && !incoming && pendingSync &&
        (e.n != null || e.late || /[^_]/.test(e.text))) {
      showIncoming(pendingSync);
    }
    if (e.type === 'message') pendingSync = null;
    if (e.type === 'sync') {
      if (e.restart && incoming) { incoming.el.remove(); incoming = null; }
      pendingSync = e;
      if (e.late) showIncoming(e);
      updateStatus();
    } else if (e.type === 'progress' && e.speedTest) {
      if (incoming) { incoming.el.remove(); incoming = null; }
      stShow();
      stState.T0 = e.T;
      if (!stState.replied) stRender(e.text, e.current, false, e.why);
    } else if (e.type === 'progress' && incoming) {
      if (e.n != null && e.n > 0 && e.n < 200) {
        // Count is known: reserve a dot for every letter still to come.
        renderReceived(incoming.bubble, e.text);
        const left = e.n - e.got;
        if (left > 0) {
          const cur = document.createElement('span');
          cur.className = 'reserve current'; cur.textContent = '•';
          const rest = document.createElement('span');
          rest.className = 'reserve'; rest.textContent = '•'.repeat(left - 1);
          incoming.bubble.append(cur, rest);
        }
        incoming.bubble.classList.remove('typing');
        // Remaining letters + closing re-sync + closing count + end.
        const secs = ((left * C.FRAME + 6 + 2 * C.FRAME + 2) * e.T) / 1000;
        incoming.meta.textContent = `receiving ${e.got} of ${e.n} letters · keep still for about ${fmtDur(secs * 1000)}`;
      } else {
        if (e.text) renderReceived(incoming.bubble, e.late ? '…' + e.text : e.text);
        incoming.meta.textContent = e.late
          ? `joined halfway · receiving… ${e.got} letters · ${fmtRate(e.T)}`
          : `receiving… ${e.got} letters · ${fmtRate(e.T)}`;
      }
      scrollDown();
    } else if (e.type === 'message' && e.speedTest) {
      if (incoming) { incoming.el.remove(); incoming = null; }
      stFinish(e);
      buzz();
      updateStatus();
    } else if (e.type === 'message' && !e.unreadable && (takeSpeedTestAck(e.text) || takeSpeedTestReply(e.text))) {
      if (incoming) { incoming.el.remove(); incoming = null; }
      updateStatus();
    } else if (e.type === 'message') {
      const m = incoming || addMessage('in', '', '');
      incoming = null;
      m.bubble.classList.remove('typing');
      if (e.unreadable && e.text.replace(/_/g, '').length === 0) {
        m.el.remove();
        const lastEl = $('#messages').lastElementChild;
        const repeat = lastEl && lastEl.classList.contains('sys') && lastEl.dataset.kind === 'unreadable';
        if (settings.showDetails && !repeat) sys('Picked up a transmission, but couldn\'t read it.', true).dataset.kind = 'unreadable';
      } else {
        const startUnknown = e.late && e.missedStart == null;
        renderReceived(m.bubble, startUnknown ? '…' + e.text : e.text);
        const bits = [time(), fmtRate(e.T)];
        const missed = e.late ? e.missedStart || 0 : 0;
        if (e.late) bits.push(startUnknown ? 'missed the start' : `missed the first ${missed} letter${missed === 1 ? '' : 's'}`);
        const lost = e.errors - missed;
        if (lost > 0) bits.push(`${lost} letter${lost > 1 ? 's' : ''} lost`);
        if (!e.late && !e.countOk && !e.endCountOk) bits.push('length uncertain');
        if (e.late) bits.push('ask for it again');
        if (e.countMismatch) bits.push('length checks disagree');
        m.meta.textContent = bits.join(' · ');
        buzz();
      }
      scrollDown();
      updateStatus();
    }
  }

  function renderReceived(bubble, text) {
    bubble.textContent = '';
    // Dim the "_" placeholders for lost letters (a real "_" can't be told apart).
    for (const part of text.split(/(_+)/)) {
      if (!part) continue;
      if (part[0] === '_') {
        const s = document.createElement('span');
        s.className = 'lost'; s.textContent = part;
        bubble.appendChild(s);
      } else bubble.appendChild(document.createTextNode(part));
    }
  }

  // =====================================================================
  // Sending
  // =====================================================================
  $('#composer').addEventListener('submit', (ev) => { ev.preventDefault(); submit(); });
  const input = $('#input');
  input.addEventListener('keydown', (ev) => {
    const touch = matchMedia('(pointer: coarse)').matches;
    if (ev.key === 'Enter' && !ev.shiftKey && !touch) { ev.preventDefault(); submit(); }
  });
  input.addEventListener('input', () => { autosize(); updateComposer(); });

  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight + 2, 120) + 'px';
  }

  function submit() {
    unlockAudio();
    const raw = input.value.replace(/\s+$/, '');
    if (!raw) return;
    const text = C.sanitize(raw);
    input.value = '';
    autosize();
    const m = addMessage('out', text, 'waiting…');
    queue.push({ text, m });
    updateComposer();
    pump();
  }

  let pumping = false;
  async function pump() {
    if (pumping || sending || !queue.length) return;
    pumping = true;
    const item = queue.shift();
    if (item.delay) await sleep(item.delay); // let the other phone get ready to listen
    try { await transmit(item); } finally { pumping = false; }
    pump();
  }

  async function transmit(item) {
    if (item.speedTest) return transmitSpeedTest(item);
    const T = item.T || speedNow();
    const enc = C.encode(item.text);
    const runs = C.toRuns(enc.bits);
    const total = enc.bits.length * T;
    sending = { cancel: false, item };
    receiver.setPaused(true); // our own flash would confuse our receiver
    incoming = null;
    const screen = useScreen();
    updateStatus(); updateComposer();
    if (screen) await screenCountdown();

    const t0 = performance.now() + (screen ? 600 : 300);
    const segs = segmentsOf(enc);
    const vizTimer = setInterval(() => {
      const u = Math.floor((performance.now() - t0) / T);
      if (u >= 0 && u < enc.bits.length) renderViz(enc, segs, u);
    }, 40);
    for (const run of runs) {
      await waitUntil(t0 + run.start * T);
      if (sending.cancel) break;
      setLight(run.level === 1);
      showSendProgress(item, enc, run.start, T, total, t0);
    }
    if (!sending.cancel) await waitUntil(t0 + total);
    setLight(false);
    clearInterval(vizTimer);
    $('#txViz').hidden = true; $('#flashViz').hidden = true;
    const cancelled = sending.cancel;
    renderSent(item.m.bubble, item.text, cancelled ? 0 : item.text.length, cancelled);
    const lag = !screen && torchLag.length ? Math.round(median(torchLag)) : 0;
    item.m.meta.textContent = cancelled ? 'stopped'
      : `${time()} · sent in ${fmtDur(total)}` + (lag ? ` · flash switching ${lag} ms` : '');
    if (lag > 0.4 * T && !cancelled) {
      sys(`This phone takes about ${lag} ms to switch its flash, which is too slow for ${fmtRate(T)}. ` +
        'Pick a slower speed in Settings, or send with the screen.', true);
    }
    if (!cancelled) chime();
    if (!cancelled && !item.T) setTimeout(countPlainSend, 1500); // a plain message, not part of a speed test
    if (item.listenAfter && !cancelled) { // an answer follows within seconds: listen straight away
      await sleep(300);
      receiver.setPaused(false);
    }
    if (screen) await screenFinished(cancelled);
    sending = null;
    updateStatus(); updateComposer();
    await sleep(600);
    if (!sending) receiver.setPaused(false);
    if (item.onDone) item.onDone(cancelled);
  }

  // =====================================================================
  // Speed test
  //
  // 1. Phone A sends A..Z, faster and faster from C on.
  // 2. Phone B works out when A is surely done (end of the closing count),
  //    waits one more second, and replies with the letter before its last
  //    good one, at the test's starting speed.
  // 3. A repeats that letter as confirmation, also at the starting speed.
  // 4. From then on A sends to B at that speed, and B expects it.
  // =====================================================================
  const records = JSON.parse(localStorage.getItem('lightchat.records') || '{}');
  const saveRecords = () => localStorage.setItem('lightchat.records', JSON.stringify(records));
  let speedTestWait = null; // sender: waiting for the reply letter

  const fmtRate = (T) => `${C.secsPerLetter(T)}s per letter`;
  /** The agreed speed for a reply letter: both phones compute the same number. */
  const agreedT = (T0, letter) => C.agreedSpeed(T0, letter.charCodeAt(0) - 65);

  function noteRecord(kind, T) {
    const r = records[kind];
    const isNew = !r || T < r.T;
    if (isNew) { records[kind] = { T, at: Date.now() }; saveRecords(); }
    return isNew;
  }

  function renderRecords() {
    const el = $('#records');
    const line = (label, r) => `<div>${label}: ${r
      ? `<b>${C.secsPerLetter(r.T)}s per letter</b> <small>(${new Date(r.at).toLocaleDateString()})</small>`
      : '<small>no test yet</small>'}</div>`;
    el.innerHTML = line('Record sending speed', records.send) + line('Record receiving speed', records.receive);
    el.hidden = !settings.showDetails;
  }

  /** The chosen receiving speed wins over nearby speeds, and allows a shortened sync at fast speeds. */
  function applyLinkSpeeds() {
    const extra = [];
    if (settings.recvSpeed !== 'auto') extra.push(+settings.recvSpeed);
    if (stState && stState.pendingT) extra.push(stState.pendingT);
    for (const s of SOURCES) rxs[s].extraSpeeds = extra;
  }

  function startSpeedTest() {
    if (dlg.open) dlg.close();
    unlockAudio();
    const text = C.SPEEDTEST_TEXT;
    const m = addMessage('out', 'Speed test: A to Z, faster and faster', 'waiting…');
    queue.push({ text, m, speedTest: true });
    updateComposer();
    pump();
  }
  $('#speedTestBtn').addEventListener('click', startSpeedTest);

  // After a few messages without an optimized speed, suggest running the speed test.
  const tipDlg = $('#optimizeTip');
  function countPlainSend() {
    if (settings.optimized) return;
    settings.sentPlain = (settings.sentPlain || 0) + 1;
    save();
    if (settings.sentPlain >= (settings.tipAt || 3) && !tipDlg.open && !dlg.open) {
      settings.tipAt = settings.sentPlain + 10; // if declined, ask again after 10 more
      save();
      tipDlg.showModal();
    }
  }
  $('#tipLater').addEventListener('click', () => tipDlg.close());
  $('#tipGo').addEventListener('click', () => { tipDlg.close(); startSpeedTest(); });

  async function transmitSpeedTest(item) {
    // Start slow enough for this phone's flash: at least 300 ms, slower if the torch is sluggish.
    const lag = useScreen() || !torchLag.length ? 0 : median(torchLag);
    const T0 = C.SPEEDS.find((s) => s >= C.SPEEDTEST_T0 && s >= 2.2 * lag) || 500;
    item.T0 = T0;
    const tl = C.timeline(item.text, T0, true);
    sending = { cancel: false, item };
    receiver.setPaused(true);
    incoming = null;
    const screen = useScreen();
    updateStatus(); updateComposer();
    if (screen) await screenCountdown();
    const t0 = performance.now() + (screen ? 600 : 300);
    const show = () => {
      const now = performance.now() - t0;
      let cur = -1;
      tl.letters.forEach((l, i) => { if (l.start <= now) cur = i; });
      let html;
      if (cur < 0) html = '<span class="lbl">Speed test: syncing</span>';
      else if (now >= tl.tailStart) html = '<span class="lbl">Speed test: closing count</span>';
      else {
        const l = tl.letters[cur];
        html = `<span class="lbl">Speed test: letter</span> <span class="ch">${l.ch}</span> · ${fmtRate(l.T)}`;
      }
      for (const id of ['#txViz', '#flashViz']) { const el = $(id); el.innerHTML = html; el.hidden = false; }
      const left = Math.max(0, tl.total - now);
      item.m.meta.textContent = `${cur < 0 ? 'syncing' : 'sending ' + item.text[Math.min(cur, 25)]} · ${fmtDur(left)} left`;
      $('#flashText').textContent = `${fmtDur(left)} left`;
    };
    const timer = setInterval(show, 60);
    for (const run of tl.runs) {
      await waitUntil(t0 + run.start);
      if (sending.cancel) break;
      setLight(run.level === 1);
    }
    if (!sending.cancel) await waitUntil(t0 + tl.total);
    setLight(false);
    clearInterval(timer);
    $('#txViz').hidden = true; $('#flashViz').hidden = true;
    const cancelled = sending.cancel;
    // Listen straight away: the reply starts about a second after the test ends.
    receiver.setPaused(false);
    if (cancelled) item.m.meta.textContent = 'stopped';
    else {
      item.m.meta.textContent = `${time()} · sent · waiting for the other phone's reply…`;
      if (screen) sys('Turn your phone back so the camera faces the other phone: its reply starts in a second.');
      // The reply: 1 s pause, maybe a 5 s countdown, and ~85 bits at the starting speed.
      const waitMs = 10000 + C.unitsFor(1) * T0;
      const wait = { m: item.m, T0, until: performance.now() + waitMs };
      speedTestWait = wait;
      const tick = () => {
        if (speedTestWait !== wait) return;
        const left = wait.until - performance.now();
        if (left <= 0 && !receiver.receiving) {
          speedTestWait = null;
          wait.m.meta.textContent = `${time()} · no reply`;
          sys('No reply to the speed test arrived from the other phone. ' +
            'Check that its camera is aimed at you, then try again.', true);
          return;
        }
        if (!receiver.receiving) wait.m.meta.textContent = `waiting for the other phone's reply · ${fmtDur(Math.max(0, left))}`;
        setTimeout(tick, 1000);
      };
      tick();
      chime();
    }
    if (screen) await screenFinished(cancelled);
    sending = null;
    updateStatus(); updateComposer();
  }

  /** Sender side: the reply to our speed test arrived. Confirm it and start using that speed. */
  let lastOwnTestAt = 0; // when this phone's own speed test last got a result
  /** Both directions done recently: don't offer yet another counter test. */
  const otherDirectionDone = () => Date.now() - lastOwnTestAt < 6 * 60 * 1000;
  function takeSpeedTestReply(text) {
    const t = text.trim();
    if (!/^[A-Z]$/.test(t) || !speedTestWait) return false;
    const { T0, m } = speedTestWait;
    speedTestWait = null;
    const T = agreedT(T0, t);
    m.meta.textContent = `${time()} · result: ${t}`;
    lastOwnTestAt = Date.now();
    const isNew = noteRecord('send', T);
    settings.speedMode = 'manual';
    settings.speed = T;
    settings.optimized = true;
    save();
    const lag = !useScreen() && torchLag.length ? Math.round(median(torchLag)) : 0;
    sys(`Speed test result: the other phone replied "${t}", so it can safely read ${fmtRate(T)}. ` +
      `Confirming with "${t}"; after that, messages go out at this speed.` + (isNew ? ' New sending record!' : '') +
      (lag ? ` This phone's flash takes about ${lag} ms to switch.` : ''));
    chime();
    // Confirmation at the starting speed, after the other phone has had time to listen again.
    queue.unshift({ text: t, T: T0, m: addMessage('out', t, 'confirming the speed test result'), delay: 5000 });
    pump();
    return true;
  }

  // Receiving side overlay.
  const stEl = $('#stOverlay');
  let stState = null;
  function stShow() {
    if (!stState) {
      stState = { done: false, m: addMessage('in', 'Speed test: A to Z, faster and faster', 'receiving…') };
      $('#stTitle').textContent = 'The other phone started a speed test';
      $('#stSub').textContent = 'Keep your camera on the other phone\'s light. The letters will come faster and faster.';
      $('#stBack').hidden = true;
      $('#stLetters').innerHTML = [...C.SPEEDTEST_TEXT].map((ch) => `<span>${ch}</span>`).join('');
      $('#stRate').textContent = '';
    }
    stEl.style.setProperty('--st-top', $('.scope-bar').getBoundingClientRect().bottom + 'px');
    stEl.hidden = false;
  }
  function stRun(text) { // letters right in a row from the start
    let k = 0;
    while (k < 26 && text[k] === C.SPEEDTEST_TEXT[k]) k++;
    return k;
  }
  function stRender(text, current, final, why) {
    const cells = $('#stLetters').children;
    let missed = 0, garbled = 0;
    for (let j = 0; j < 26; j++) {
      const c = cells[j];
      c.className = '';
      if (j < text.length) {
        if (text[j] === C.SPEEDTEST_TEXT[j]) c.className = 'ok';
        else if (why && why[j] === 'missed') { c.className = 'miss'; missed++; }
        else { c.className = 'bad'; garbled++; }
      } else if (!final && j === current) c.className = 'cur';
    }
    $('#stLegend').textContent = (missed || garbled)
      ? 'Orange: blinks seen but the letter came out wrong. Dashed: no blink seen where the letter should start.'
      : '';
    const run = stRun(text);
    const T0 = stState.T0 || C.SPEEDTEST_T0;
    $('#stRate').innerHTML = run
      ? `${final ? 'Fastest speed read reliably' : 'Fastest so far'}: <b>${C.SPEEDTEST_TEXT[run - 1]}</b>, ${fmtRate(C.speedTestT(T0, run - 1))}`
      : (final ? 'No letters could be read.' : 'Nothing read yet.');
  }

  /** Receiver side: the test is over (or we stopped hearing it). Reply once the sender is surely done. */
  function stFinish(e) {
    stShow();
    if (stState.replied) return;
    const st = stState;
    st.replied = true;
    st.T0 = e.T;
    stRender(e.text, -1, true, e.why);
    const run = stRun(e.text);
    // Three letters of margin: one good run is a single lucky sample per speed,
    // and a whole message must survive at the agreed speed.
    const reply = C.SPEEDTEST_TEXT[Math.max(0, run - 4)];
    const T = agreedT(e.T, reply);
    st.pendingT = T;
    applyLinkSpeeds();
    st.m.meta.textContent = `${time()} · read up to ${run ? C.SPEEDTEST_TEXT[run - 1] : 'nothing'} · replying "${reply}"`;
    // The sender is done at the end of the closing count; reply one second later.
    const end = e.expectedEnd != null ? e.expectedEnd : performance.now();
    const delay = Math.max(0, end + 1000 - performance.now());
    $('#stTitle').textContent = 'Speed test finished';
    $('#stSub').textContent = `Replying with "${reply}" (${fmtRate(T)}, three letters slower than the fastest it read, for safety) once the other phone is done.` +
      (useScreen() ? ' Get ready to turn your phone around.' : '');
    queue.push({
      text: reply, T: e.T, delay, listenAfter: true,
      m: addMessage('out', reply, 'speed test reply'),
      onDone: (cancelled) => {
        if (stState !== st) return;
        if (cancelled) { $('#stSub').textContent = 'Reply stopped.'; st.m.meta.textContent = `${time()} · reply stopped`; $('#stBack').hidden = false; return; }
        st.awaitAck = reply;
        $('#stSub').textContent = `Replied with "${reply}". Waiting for the other phone to confirm…`;
        // Confirmation: a short pause, maybe a 5 s countdown, ~85 bits at the starting speed.
        const giveUp = () => {
          if (stState !== st || !st.awaitAck) return;
          if (receiver.receiving) { st.ackTimer = setTimeout(giveUp, 1000); return; }
          st.awaitAck = null;
          $('#stSub').textContent = `No confirmation arrived, so the speed wasn't agreed. Messages keep their usual speed.`;
          st.m.meta.textContent = `${time()} · replied "${reply}" · no confirmation`;
          $('#stBack').hidden = false;
        };
        st.ackTimer = setTimeout(giveUp, 15000 + C.unitsFor(1) * e.T);
      },
    });
    updateComposer();
    pump();
  }

  /** Receiver side: the other phone repeated our reply letter, so the speed is agreed. */
  function takeSpeedTestAck(text) {
    if (!stState || !stState.awaitAck || text.trim() !== stState.awaitAck) return false;
    clearTimeout(stState.ackTimer);
    stState.awaitAck = null;
    const T = stState.pendingT;
    settings.recvSpeed = T;
    save();
    // Like the agreed speed, the record only counts once the other phone confirmed it.
    const isNew = noteRecord('receive', T);
    applyLinkSpeeds();
    stShow();
    $('#stTitle').textContent = 'Speed agreed';
    const both = otherDirectionDone();
    $('#stSub').textContent = `The other phone confirmed "${text.trim()}". From now on it sends to you at ${fmtRate(T)}.` +
      (isNew ? ' New receiving record!' : '') +
      (both ? ' Both directions are now optimized.' : ' Want to measure the other direction too?');
    $('#stBack').hidden = both;
    stState.m.meta.textContent = `${time()} · speed agreed: ${fmtRate(T)}`;
    chime();
    return true;
  }
  $('#stClose').addEventListener('click', () => { stEl.hidden = true; if (stState) clearTimeout(stState.ackTimer); stState = null; applyLinkSpeeds(); });
  $('#stBack').addEventListener('click', () => { stEl.hidden = true; if (stState) clearTimeout(stState.ackTimer); stState = null; applyLinkSpeeds(); startSpeedTest(); });
  applyLinkSpeeds();

  function showSendProgress(item, enc, unit, T, total, t0) {
    let done = 0;
    while (done < enc.charStart.length && enc.charStart[done] + C.FRAME <= unit) done++;
    let phase;
    if (unit < enc.dataStart) phase = 'syncing';
    else if (unit < enc.dataEnd) phase = `sending ${Math.min(done + 1, item.text.length)} of ${item.text.length}`;
    else phase = 'finishing';
    const left = Math.max(0, t0 + total - performance.now());
    renderSent(item.m.bubble, item.text, done, false);
    item.m.meta.textContent = `${phase} · ${fmtDur(left)} left`;
    $('#flashText').textContent = `${phase} · ${fmtDur(left)} left`;
  }

  // ---------- "what is being sent right now" ----------
  function segmentsOf(enc) {
    const n = enc.text.length, F = C.FRAME, segs = [];
    const add = (start, len, kind, label, value) => segs.push({ start, len, kind, label, value });
    add(0, 14, 'sync', 'Sync pattern');
    add(14, F, 'frame', `Letter count: ${n}`, n);
    add(25, F, 'frame', 'Count check (inverted)', ~n & 127);
    add(36, 6, 'mark', 'Re-sync pulse');
    enc.charStart.forEach((st, i) => add(st, F, 'char', `Letter ${i + 1} of ${n}`, enc.text.charCodeAt(i)));
    add(enc.dataEnd, 6, 'mark', 'Re-sync pulse');
    add(enc.dataEnd + 6, F, 'frame', `Letter count again: ${n}`, n);
    add(enc.dataEnd + 6 + F, F, 'frame', 'Count check (inverted)', ~n & 127);
    add(enc.dataEnd + 6 + 2 * F, 2, 'end', 'End');
    return segs;
  }

  let lastVizKey = '';
  function renderViz(enc, segs, unit) {
    const seg = segs.find((s) => unit >= s.start && unit < s.start + s.len);
    if (!seg) return;
    const key = seg.start + ':' + unit;
    if (key === lastVizKey) return;
    lastVizKey = key;
    const esc = (x) => x.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const cells = enc.bits.slice(seg.start, seg.start + seg.len)
      .map((b, i) => {
        const g = b ? '█' : '·';
        return seg.start + i === unit ? `<span class="cur">${g}</span>` : g;
      }).join('');
    let head = `<span class="lbl">${esc(seg.label)}</span>`;
    let legend = '';
    if (seg.kind === 'char' || seg.kind === 'frame') {
      const v = seg.value;
      const shown = seg.kind === 'char'
        ? (v === 10 ? '⏎' : v === 32 ? '␣' : String.fromCharCode(v))
        : String(v);
      head += `  <span class="ch">${esc(shown)}</span> = ${v.toString(2).padStart(7, '0')}`;
      legend = '\n<span class="legend">S0123456P--</span>';
    }
    const html = `${head}\n<span class="bits">${cells}</span>${legend}`;
    for (const id of ['#txViz', '#flashViz']) { const el = $(id); el.innerHTML = html; el.hidden = false; }
  }

  function renderSent(bubble, text, done, cancelled) {
    bubble.textContent = '';
    bubble.appendChild(document.createTextNode(text.slice(0, done)));
    if (done < text.length) {
      const s = document.createElement('span');
      s.className = 'pending';
      s.textContent = text.slice(done);
      bubble.appendChild(s);
    }
    if (cancelled) bubble.style.opacity = '.6';
  }

  const COUNTDOWN = 5;
  async function screenCountdown() {
    const fl = $('#flash'), big = $('#flashBig');
    fl.hidden = false; fl.classList.remove('on');
    for (let i = COUNTDOWN; i > 0 && sending && !sending.cancel; i--) {
      big.innerHTML = `Turn your phone around<br>so the <b>screen</b> faces the other person<br><span class="count">${i}</span>`;
      $('#flashText').textContent = 'Starting…';
      tick();
      await sleep(1000);
    }
    big.textContent = '';
  }

  async function screenFinished(cancelled) {
    const fl = $('#flash'), big = $('#flashBig');
    fl.classList.remove('on');
    big.innerHTML = cancelled ? 'Stopped' : 'Done ✓<br>You can turn your phone back';
    $('#flashText').textContent = '';
    await sleep(cancelled ? 800 : 2500);
    big.textContent = '';
    fl.hidden = true;
  }

  // ---------- sounds ----------
  let audio = null;
  function unlockAudio() {
    // Must happen inside a tap, or iOS keeps the audio muted.
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
    } catch (e) { audio = null; }
  }
  function tone(freq, start, dur, vol = 0.25) {
    if (!audio || !settings.sound) return;
    const o = audio.createOscillator(), g = audio.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    const t = audio.currentTime + start;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(audio.destination);
    o.start(t); o.stop(t + dur + 0.05);
  }
  function tick() { tone(880, 0, 0.08, 0.12); }
  function chime() {
    tone(660, 0, 0.25); tone(880, 0.18, 0.25); tone(1320, 0.36, 0.45);
    vibrate([120, 80, 120]);
  }

  function stopSending() {
    if (sending) sending.cancel = true;
    for (const q of queue.splice(0)) { q.m.meta.textContent = 'not sent'; q.m.bubble.style.opacity = '.6'; }
  }
  $('#flashStop').addEventListener('click', stopSending);

  function updateComposer() {
    const hint = $('#hint');
    hint.textContent = '';
    hint.classList.remove('sending');
    renderMode();
    if (sending) {
      hint.classList.add('sending');
      const t = document.createElement('span');
      t.textContent = `Sending… keep pointed at the other phone.${queue.length ? ' ' + queue.length + ' more waiting.' : ''}`;
      hint.append(t);
      const b = document.createElement('button');
      b.className = 'stop-btn'; b.type = 'button'; b.textContent = 'Stop';
      b.onclick = stopSending;
      hint.append(b);
      return;
    }
    const text = C.sanitize(input.value.replace(/\s+$/, ''));
    if (text.length) {
      const secs = C.unitsFor(text.length) * speedNow() / 1000;
      let s = `${text.length}/${C.MAX_LEN} · about ${fmtDur(secs * 1000)} to send`;
      if (/[^\n\x20-\x7e]/.test(input.value.replace(/\r/g, ''))) s += ' · special characters become ?';
      hint.textContent = s;
    }
  }

  // =====================================================================
  // Status bar + scope
  // =====================================================================
  function updateStatus() {
    const st = $('#status');
    st.classList.remove('live');
    if (sending) st.textContent = useScreen() ? 'Sending with the screen' : 'Sending with the flash';
    else if (receiver.receiving) { st.textContent = 'Receiving…'; st.classList.add('live'); }
    else if (performance.now() - receiver.stats.lastEdgeT < 3000 && receiver.stats.edges > 4)
      st.textContent = 'Seeing blinks, waiting for the start signal…';
    else st.textContent = useScreen() ? 'Listening · sends with screen' : 'Listening · ready to send';
  }
  setInterval(() => { if (!$('#chat').hidden) updateStatus(); }, 1000);

  /** Camera frames per second actually received over the last 2 seconds. */
  function fpsNow() {
    const n = scopeBuf.length;
    if (n < 2) return 0;
    const tEnd = scopeBuf[n - 1].t;
    let i = n - 1;
    while (i > 0 && scopeBuf[i - 1].t > tEnd - 2000) i--;
    return Math.round((n - 1 - i) / ((tEnd - scopeBuf[i].t) / 1000 || 1));
  }

  function drawScope() {
    const cv = $('#scope');
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth, h = cv.clientHeight;
    if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    if (scopeBuf.length > 1) {
      // Plot the signal currently followed, over the whole history.
      const cur = scopeBuf[scopeBuf.length - 1].src;
      for (const p of scopeBuf) p.y = p.ys[cur] != null ? p.ys[cur] : p.y;
      const tEnd = scopeBuf[scopeBuf.length - 1].t, tStart = tEnd - 8000;
      let lo = Infinity, hi = -Infinity;
      for (const p of scopeBuf) { lo = Math.min(lo, p.y); hi = Math.max(hi, p.y); }
      if (hi - lo < 20) { const m = (hi + lo) / 2; lo = m - 10; hi = m + 10; }
      const X = (t) => (t - tStart) / 8000 * w;
      const Y = (y) => h - 4 - (y - lo) / (hi - lo) * (h - 8);
      // detected "on" periods
      g.fillStyle = 'rgba(74, 222, 128, .22)';
      for (let i = 1; i < scopeBuf.length; i++) {
        if (scopeBuf[i].lvl) g.fillRect(X(scopeBuf[i - 1].t), 0, X(scopeBuf[i].t) - X(scopeBuf[i - 1].t) + 0.5, h);
      }
      // threshold
      const last = scopeBuf[scopeBuf.length - 1];
      if (last.ok) {
        g.strokeStyle = 'rgba(127,127,127,.6)'; g.setLineDash([3, 3]);
        g.beginPath(); g.moveTo(0, Y(last.thr)); g.lineTo(w, Y(last.thr)); g.stroke(); g.setLineDash([]);
      }
      // brightness
      g.strokeStyle = '#f5b400'; g.lineWidth = 1.5;
      g.beginPath();
      scopeBuf.forEach((p, i) => (i ? g.lineTo(X(p.t), Y(p.y)) : g.moveTo(X(p.t), Y(p.y))));
      g.stroke();
      const sig = $('#signal');
      const st = receiver.stats;
      const recent = performance.now() - st.lastEdgeT < 4000;
      if (!settings.showDetails) {
        sig.textContent = !last.ok ? 'no signal detected' : receiver.receiving ? 'signal detected'
          : recent ? 'light blinking' : 'waiting for light';
      } else {
        // Where the light was found: in the square, a bright spot anywhere, or the whole picture's brightness.
        const where = settings.strict ? '' : { center: 'light in square · ', wideTop: 'light elsewhere · ', wideMean: 'whole picture · ' }[shownSrc];
        sig.textContent = !last.ok ? `${fpsNow()} fps · no signal detected`
          : `${where}${fpsNow()} fps · signal ${Math.round(receiver.contrast)} · blinks ${st.edges >> 1}` +
            (recent && st.lastOn ? ` · on ${Math.round(st.lastOn)} / off ${Math.round(st.lastOff)} ms` : '');
      }
      $('#reticle').classList.toggle('on', !!last.lvl);
    }
    requestAnimationFrame(drawScope);
  }

  // =====================================================================
  // Settings
  // =====================================================================
  const dlg = $('#settings');
  $('#settingsBtn').addEventListener('click', () => {
    $('#speed').value = settings.speedMode === 'auto' ? 'auto' : String(settings.speed);
    $('#recvSpeed').value = String(settings.recvSpeed);
    renderDetailFields();
    renderSpeedNote();
    $('#target').value = settings.target; $('#targetOut').textContent = Math.round(settings.target * 100) + '%';
    $('#sens').value = settings.sens; $('#sensOut').textContent = settings.sens;
    $('#testFlash').hidden = !torchOK;
    $('#keepAwake').checked = wakeLockSupported && settings.keepAwake;
    $('#strict').checked = settings.strict;
    $('#showDetails').checked = settings.showDetails;
    $('#sound').checked = settings.sound;
    $('#vibrate').checked = settings.vibrate && !!navigator.vibrate;
    $('#fastCam').checked = settings.fastCam;
    $('#shutter').value = String(settings.shutter);
    $('#shutterField').hidden = !manualExposure || !settings.fastCam;
    renderRecords();
    $('#speedTestBtn').disabled = !!sending;
    dlg.showModal();
  });
  dlg.addEventListener('close', () => { updateComposer(); updateStatus(); });

  function renderSpeedNote() {
    const long = (T) => `${C.secsPerLetter(T)} seconds per letter`;
    $('#speedAutoNote').textContent = `Automatic is ${long(DAY_SPEED)} from 9:00 to 16:00 and ${long(NIGHT_SPEED)} at other times` +
      ` (now: ${long(speedNow())}).`;
  }
  $('#speed').addEventListener('change', (e) => {
    if (e.target.value === 'auto') settings.speedMode = 'auto';
    else { settings.speedMode = 'manual'; settings.speed = +e.target.value; }
    save();
    renderSpeedNote();
  });
  $('#target').addEventListener('input', (e) => {
    settings.target = +e.target.value; save();
    $('#targetOut').textContent = Math.round(settings.target * 100) + '%';
    layoutViewfinder();
  });
  $('#sens').addEventListener('input', (e) => {
    settings.sens = +e.target.value; save();
    receiver.minContrast = settings.sens;
    $('#sensOut').textContent = settings.sens;
  });
  // Flash / Screen switch above the message box. Flash is greyed out where
  // the browser can't control it (iPhones).
  function renderMode() {
    const f = $('#modeFlash'), sc = $('#modeScreen');
    f.disabled = !torchOK || !!sending;
    f.classList.toggle('unavailable', !torchOK);
    sc.disabled = !!sending;
    f.setAttribute('aria-checked', String(!useScreen()));
    sc.setAttribute('aria-checked', String(useScreen()));
    f.title = torchOK ? '' : 'This browser can\'t control the flash';
    $('#modeNote').textContent = !torchOK ? 'no flash on this device'
      : useScreen() ? 'face the screen to them' : '';
    input.placeholder = 'Message';
  }
  $('#modeFlash').addEventListener('click', () => { if (torchOK) { settings.useScreen = false; save(); renderMode(); updateStatus(); } });
  $('#modeScreen').addEventListener('click', () => { settings.useScreen = true; save(); renderMode(); updateStatus(); });
  $('#zoom').addEventListener('input', (e) => { settings.zoom = +e.target.value; save(); if (!sending) applyCamera(false); });
  $('#exposure').addEventListener('input', (e) => {
    settings.exposure = +e.target.value; save();
    $('#exposureOut').textContent = settings.exposure.toFixed(1);
    if (!sending) applyCamera(false);
  });
  $('#camera').addEventListener('change', async (e) => {
    settings.deviceId = e.target.value; settings.zoom = null; settings.exposure = null; save();
    try { await openCamera(settings.deviceId); await announceCapabilities(); }
    catch (err) { sys('Could not switch camera: ' + friendlyError(err), true); }
  });
  $('#testFlash').addEventListener('click', async () => {
    if (sending) return;
    receiver.setPaused(true);
    for (let i = 0; i < 3; i++) { setLight(true); await sleep(300); setLight(false); await sleep(300); }
    receiver.setPaused(false);
  });

  // =====================================================================
  // Helpers
  // =====================================================================
  function addMessage(dir, text, meta) {
    const el = document.createElement('div');
    el.className = 'msg ' + dir;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text;
    const m = document.createElement('div');
    m.className = 'meta';
    m.textContent = meta || '';
    el.append(bubble, m);
    $('#messages').appendChild(el);
    scrollDown();
    return { el, bubble, meta: m };
  }
  function sys(text, warn) {
    const el = document.createElement('div');
    el.className = 'sys' + (warn ? ' warn' : '');
    el.textContent = text;
    $('#messages').appendChild(el);
    scrollDown();
    return el;
  }
  function scrollDown() { const m = $('#messages'); m.scrollTop = m.scrollHeight; }
  function time() { return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  function fmtDur(ms) {
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
  }
  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
  function waitUntil(at) {
    return new Promise((resolve) => {
      const tick = () => {
        const d = at - performance.now();
        if (d <= 1) resolve();
        else setTimeout(tick, d > 25 ? d - 15 : 0);
      };
      tick();
    });
  }
  function vibrate(pattern) { if (settings.vibrate && navigator.vibrate) navigator.vibrate(pattern); }
  function buzz() { vibrate(60); }
  $('#sound').addEventListener('change', (e) => { settings.sound = e.target.checked; save(); });
  $('#vibrate').addEventListener('change', (e) => { settings.vibrate = e.target.checked; save(); if (settings.vibrate) buzz(); });
  if (!navigator.vibrate) {
    $('#vibrate').disabled = true;
    $('#vibrateNote').textContent = '(this browser can\'t vibrate the phone)';
  }

  // ---------- Screen Wake Lock API ----------
  const wakeLockSupported = 'wakeLock' in navigator;
  /** Top-bar button: on (screen kept awake), pending (wanted but not held), or off. */
  function renderWakeBtn() {
    const b = $('#wakeBtn');
    const held = !!(wakeLock && !wakeLock.released);
    const on = wakeLockSupported && settings.keepAwake;
    b.hidden = !settings.showDetails;
    b.classList.toggle('on', on && held);
    b.classList.toggle('pending', on && !held);
    b.setAttribute('aria-pressed', String(on));
    const label = !wakeLockSupported ? 'Keep screen awake: not supported by this browser'
      : !on ? 'Keep screen awake: off (tap to turn on)'
      : held ? 'Keep screen awake: on (tap to turn off)'
      : 'Keep screen awake: on, but the browser hasn\'t allowed it yet (tap to turn off)';
    b.setAttribute('aria-label', label);
    b.title = label;
  }
  $('#wakeBtn').addEventListener('click', async () => {
    if (!wakeLockSupported) { sys('This browser can\'t keep the screen awake. Change the auto-lock time in your phone settings instead.', true); return; }
    settings.keepAwake = !settings.keepAwake; save();
    $('#keepAwake').checked = settings.keepAwake;
    await applyWakeLock();
  });
  async function applyWakeLock() {
    try { await applyWakeLockInner(); } finally { renderWakeBtn(); }
  }
  async function applyWakeLockInner() {
    if (settings.keepAwake && stream) {
      if (!wakeLockSupported || (wakeLock && !wakeLock.released) || document.visibilityState !== 'visible') return;
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; renderWakeBtn(); });
      } catch (e) {
        console.warn('Wake lock refused', e);
        $('#keepAwakeNote').textContent = '(the browser refused, e.g. because battery saver is on)';
      }
    } else if (wakeLock) {
      const w = wakeLock; wakeLock = null;
      try { await w.release(); } catch (e) { /* already released */ }
    }
  }
  if (!wakeLockSupported) {
    $('#keepAwake').disabled = true;
    $('#keepAwakeNote').textContent = '(not supported by this browser: change the auto-lock time in your phone settings instead)';
  }
  $('#fastCam').addEventListener('change', (e) => {
    settings.fastCam = e.target.checked; save();
    $('#shutterField').hidden = !manualExposure || !settings.fastCam;
    $('#exposureField').hidden = !caps.exposureCompensation || (manualExposure && settings.fastCam);
    if (!sending) applyCamera(false);
  });
  $('#shutter').addEventListener('change', (e) => {
    settings.shutter = +e.target.value; save();
    if (!sending) applyCamera(false);
  });
  function renderDetailFields() {
    for (const el of document.querySelectorAll('.version-detail')) el.hidden = !settings.showDetails;
    $('#reticle').hidden = !settings.strict;
    $('#viewfinder').title = settings.strict ? 'Tunnel vision on: only the yellow square is watched. Tap to turn off.'
      : 'Tunnel vision off: the whole picture is watched. Tap to only watch the center.';
    renderWakeBtn();
    $('#targetField').hidden = !settings.strict;
    $('#sensField').hidden = !settings.showDetails;
    renderRecords();
  }
  $('#showDetails').addEventListener('change', (e) => { settings.showDetails = e.target.checked; save(); renderDetailFields(); });
  renderDetailFields();
  $('#recvSpeed').addEventListener('change', (e) => {
    settings.recvSpeed = e.target.value === 'auto' ? 'auto' : +e.target.value;
    save();
    applyLinkSpeeds();
  });
  function setStrict(on) {
    settings.strict = on; save();
    $('#strict').checked = on;
    renderDetailFields();
    if (!sending) receiver.setPaused(false); // start fresh with the new set of signals
    shownSrc = 'center';
    scopeBuf.length = 0;
  }
  $('#strict').addEventListener('change', (e) => setStrict(e.target.checked));
  // Tapping the camera preview toggles tunnel vision.
  $('#viewfinder').addEventListener('click', () => setStrict(!settings.strict));
  $('#keepAwake').addEventListener('change', (e) => { settings.keepAwake = e.target.checked; save(); applyWakeLock(); });

  document.addEventListener('visibilitychange', () => {
    // The browser drops the lock whenever the page is hidden; take it again on return.
    if (document.visibilityState === 'visible') applyWakeLock();
    if (document.visibilityState === 'hidden' && sending) {
      // Timers are throttled in the background, which would garble the message.
      stopSending();
    }
  });
})();
