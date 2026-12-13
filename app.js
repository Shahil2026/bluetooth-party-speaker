'use strict';
/* Bluetooth Party Speaker — kai phone, ek speaker.
   Original code. Transport: public MQTT-over-WSS broker (koi apna server nahi).
   Note: naam me Bluetooth hai, asal me phone internet + room code se judte hain. */

const $ = (id) => document.getElementById(id);
const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://mqtt.eclipseprojects.io:443/mqtt',
  'wss://test.mosquitto.org:8081/mqtt'
];
// Test ke liye apna broker: ?broker=ws://127.0.0.1:8888 (sirf isi device par asar)
const _brokerOverride = new URLSearchParams(location.search).get('broker');
if (_brokerOverride && /^wss?:\/\//.test(_brokerOverride)) BROKERS.unshift(_brokerOverride);
const TOPIC_PREFIX = 'bluetooth-party-speaker/v1/';
const MAX_FILE = 25 * 1024 * 1024;
const SCHEDULE_MS = 2500; // play command itni der baad sab par ek saath shuru

const state = {
  me: { id: 'd' + Math.random().toString(36).slice(2, 10), name: '', role: 'guest' },
  room: null, client: null, brokerIdx: 0, connected: false, reconnectTimer: null,
  peers: new Map(), // id -> {name, role, lastSeen}
  hostId: null,
  clockOffset: 0, // hostTime - localTime (guest ke liye)
  rtt: null, pingSamples: [],
  track: null, // {kind,title,videoId,url,fileId,fileName,size}
  playing: false,
  speakerOn: false,
  volume: 0.9, muted: false, channel: 0,
  localFile: null, // host: {fileId,name,size,type,buffer}
  guestFile: { fileId: null, blobUrl: null, ready: false, receiving: false },
  rtcPeers: new Map(), // host: guestId -> {pc, dc}; guest: hostId -> {pc}
  wakeLock: null,
  joinTime: 0, hostWarned: false,
  pendingPlayTimer: null,
  lastSyncAt: 0
};

/* ---------------- chhote helpers ---------------- */
function toast(msg, ms = 2800) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => { t.hidden = true; }, ms);
}
function fmtTime(s) {
  if (!isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function hostNow() { return Date.now() + (state.me.role === 'host' ? 0 : state.clockOffset); }
function roomLink() {
  // APK ke andar bundled copy se chale to bhi doston ko live link hi bhejo
  if (location.protocol === 'file:') {
    return 'https://shahil2026.github.io/bluetooth-party-speaker/?room=' + state.room;
  }
  return location.origin + location.pathname + '?room=' + state.room;
}
function setStatus(text, cls) {
  const el = $('conn-status');
  el.textContent = text;
  el.className = 'status-pill ' + cls;
}
function playerMsg(msg) { $('player-msg').textContent = msg || ''; }

/* ---------------- audio engine ---------------- */
const audioEl = $('audio-el');
let actx = null, masterGain = null, panner = null, mediaSrc = null, mediaSrcForBlob = false;

function ensureAudioCtx() {
  if (!actx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    actx = new AC();
    masterGain = actx.createGain();
    panner = actx.createStereoPanner ? actx.createStereoPanner() : null;
    if (panner) { masterGain.connect(panner); panner.connect(actx.destination); }
    else masterGain.connect(actx.destination);
    applyVolume();
  }
  if (actx.state === 'suspended') actx.resume();
  return actx;
}
function routeAudioElThroughCtx(useCtx) {
  // Sirf blob (apni file) ko WebAudio se bhejo taaki Left/Right chale.
  // Bahari URL ko WebAudio se bhejne par CORS ki wajah se awaaz band ho sakti hai.
  if (useCtx && !mediaSrc && ensureAudioCtx()) {
    try {
      mediaSrc = actx.createMediaElementSource(audioEl);
      mediaSrc.connect(masterGain);
      mediaSrcForBlob = true;
    } catch (e) { /* pehle se juda hai */ }
  }
}
function applyVolume() {
  const v = state.muted ? 0 : state.volume;
  if (masterGain) masterGain.gain.value = v;
  audioEl.volume = mediaSrcForBlob ? 1 : v;
  if (panner) panner.pan.value = state.channel;
  if (ytPlayer && ytReady) {
    try { ytPlayer.setVolume(Math.round(v * 100)); if (v === 0) ytPlayer.mute(); else ytPlayer.unMute(); } catch (e) {}
  }
  $('vol-val').textContent = Math.round(state.volume * 100) + '%';
  $('btn-mute').textContent = state.muted || state.volume === 0 ? '🔇' : '🔊';
}

/* ---- Demo Beat (WebAudio synthesized loop, koi file nahi) ---- */
const DEMO = { bpm: 122, bars: 4, playing: false, startCtx: 0, startPos: 0, timer: null, nextStep: 0, nextTime: 0 };
DEMO.loopDur = (60 / DEMO.bpm) * 4 * DEMO.bars; // ~7.87s loop
function demoPosition() {
  if (!DEMO.playing || !actx) return DEMO.startPos % DEMO.loopDur;
  return (DEMO.startPos + (actx.currentTime - DEMO.startCtx)) % DEMO.loopDur;
}
function demoNote(freq, t, dur, type, gainVal, slideTo) {
  const o = actx.createOscillator(), g = actx.createGain();
  o.type = type; o.frequency.setValueAtTime(freq, t);
  if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
  g.gain.setValueAtTime(gainVal, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  o.connect(g); g.connect(masterGain);
  o.start(t); o.stop(t + dur + 0.05);
}
function demoNoise(t, dur, gainVal, highpass) {
  const len = Math.max(1, Math.floor(actx.sampleRate * dur));
  const buf = actx.createBuffer(1, len, actx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const src = actx.createBufferSource(); src.buffer = buf;
  const f = actx.createBiquadFilter(); f.type = highpass ? 'highpass' : 'bandpass';
  f.frequency.value = highpass ? 6000 : 1800;
  const g = actx.createGain(); g.gain.value = gainVal;
  src.connect(f); f.connect(g); g.connect(masterGain);
  src.start(t);
}
const BASSLINE = [55, 0, 55, 0, 65.41, 0, 55, 0, 49, 0, 49, 0, 73.42, 0, 82.41, 0];
const MELODY = [440, 0, 523.25, 0, 659.25, 0, 523.25, 0, 587.33, 0, 440, 0, 392, 0, 440, 0];
function demoScheduleStep(step, t) {
  const s16 = step % 16, bar = Math.floor(step / 16) % DEMO.bars;
  if (s16 % 4 === 0) demoNote(150, t, 0.24, 'sine', 0.9, 45);            // kick
  if (s16 === 4 || s16 === 12) demoNoise(t, 0.16, 0.5, false);           // snare
  if (s16 % 2 === 0) demoNoise(t, 0.05, 0.16, true);                     // hat
  else demoNoise(t, 0.03, 0.07, true);
  const bass = BASSLINE[s16];
  if (bass) demoNote(bass * (bar === 3 ? 1.122 : 1), t, 0.22, 'sawtooth', 0.20);
  const mel = MELODY[s16];
  if (mel && bar >= 1) demoNote(mel, t, 0.2, 'triangle', 0.22);
  if (bar === 3 && s16 >= 12) demoNoise(t, 0.3, 0.10 + (s16 - 12) * 0.06, true); // build-up
}
function demoStartAt(pos) {
  if (!ensureAudioCtx()) return;
  demoStopScheduler();
  DEMO.playing = true;
  DEMO.startPos = pos % DEMO.loopDur;
  DEMO.startCtx = actx.currentTime + 0.06;
  const stepDur = 60 / DEMO.bpm / 4;
  DEMO.nextStep = Math.floor(DEMO.startPos / stepDur);
  DEMO.nextTime = DEMO.startCtx + (DEMO.nextStep * stepDur - DEMO.startPos);
  if (DEMO.nextTime < actx.currentTime) { DEMO.nextStep++; DEMO.nextTime += stepDur; }
  const tick = () => {
    if (!DEMO.playing) return;
    while (DEMO.nextTime < actx.currentTime + 0.25) {
      demoScheduleStep(DEMO.nextStep, DEMO.nextTime);
      DEMO.nextStep++; DEMO.nextTime += stepDur;
    }
  };
  tick();
  DEMO.timer = setInterval(tick, 90);
}
function demoStopScheduler() { if (DEMO.timer) { clearInterval(DEMO.timer); DEMO.timer = null; } }
function demoPause() {
  DEMO.startPos = demoPosition();
  DEMO.playing = false;
  demoStopScheduler();
}

/* ---------------- YouTube ---------------- */
let ytPlayer = null, ytReady = false, ytApiLoading = false, ytPendingId = null;
function extractYouTubeId(url) {
  if (!url) return null;
  url = url.trim();
  const patterns = [
    /(?:youtube\.com\/(?:watch\?[^#]*v=|shorts\/|live\/|embed\/|v\/)|youtu\.be\/|youtube-nocookie\.com\/embed\/)([A-Za-z0-9_-]{11})/,
    /^([A-Za-z0-9_-]{11})$/
  ];
  for (const p of patterns) { const m = url.match(p); if (m) return m[1]; }
  return null;
}
function loadYouTubeApi(cb) {
  if (window.YT && window.YT.Player) return cb();
  if (ytApiLoading) { const iv = setInterval(() => { if (window.YT && window.YT.Player) { clearInterval(iv); cb(); } }, 200); return; }
  ytApiLoading = true;
  const tag = document.createElement('script');
  tag.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(tag);
  const iv = setInterval(() => { if (window.YT && window.YT.Player) { clearInterval(iv); cb(); } }, 200);
}
function ensureYtPlayer(videoId) {
  $('yt-wrap').hidden = false;
  loadYouTubeApi(() => {
    if (ytPlayer && ytReady) {
      ytPlayer.cueVideoById(videoId);
      return;
    }
    ytPendingId = videoId;
    ytPlayer = new YT.Player('yt-player', {
      videoId: videoId,
      playerVars: { playsinline: 1, controls: 0, rel: 0, modestbranding: 1 },
      events: {
        onReady: () => { ytReady = true; applyVolume(); },
        onError: (e) => {
          if (e.data === 101 || e.data === 150) {
            playerMsg('⚠️ Ye YouTube video bahar bajne se roka gaya hai (embed band hai). Host koi dusra video lagaye.');
          } else if (e.data === 100) {
            playerMsg('⚠️ Ye video mila nahi ya hata diya gaya hai. Host dusra link lagaye.');
          } else {
            playerMsg('⚠️ YouTube video load nahi hua (error ' + e.data + '). Internet check karke host phir se lagaye.');
          }
        }
      }
    });
  });
}
function ytDuration() { try { return ytReady ? (ytPlayer.getDuration() || 0) : 0; } catch (e) { return 0; } }
function ytPosition() { try { return ytReady ? (ytPlayer.getCurrentTime() || 0) : 0; } catch (e) { return 0; } }

/* ---------------- player abstraction ---------------- */
function currentPosition() {
  if (!state.track) return 0;
  if (state.track.kind === 'demo') return demoPosition();
  if (state.track.kind === 'youtube') return ytPosition();
  return audioEl.currentTime || 0;
}
function currentDuration() {
  if (!state.track) return 0;
  if (state.track.kind === 'demo') return DEMO.loopDur;
  if (state.track.kind === 'youtube') return ytDuration();
  return isFinite(audioEl.duration) ? audioEl.duration : 0;
}
function localPlayAt(position, delayMs) {
  clearTimeout(state.pendingPlayTimer);
  const start = () => {
    if (!state.track) return;
    ensureAudioCtx();
    if (state.track.kind === 'demo') demoStartAt(position);
    else if (state.track.kind === 'youtube') {
      if (ytReady) { ytPlayer.seekTo(position, true); ytPlayer.playVideo(); }
      else { const iv = setInterval(() => { if (ytReady) { clearInterval(iv); ytPlayer.seekTo(position, true); ytPlayer.playVideo(); } }, 250); setTimeout(() => clearInterval(iv), 15000); }
    } else {
      try { audioEl.currentTime = position; } catch (e) {}
      const p = audioEl.play();
      if (p && p.catch) p.catch(() => playerMsg('⚠️ Is phone par awaaz shuru nahi hui. "Speaker ON karo" dabao ya screen par ek baar tap karo.'));
    }
    state.playing = true;
    updatePlayerUI();
  };
  if (delayMs > 30) {
    // seek pehle se karke rakho taaki start turant ho
    if (state.track && (state.track.kind === 'audio' || state.track.kind === 'file')) {
      try { audioEl.currentTime = position; } catch (e) {}
    }
    state.pendingPlayTimer = setTimeout(start, delayMs);
  } else start();
}
function localPause(position) {
  clearTimeout(state.pendingPlayTimer);
  if (!state.track) return;
  if (state.track.kind === 'demo') { demoPause(); if (typeof position === 'number') DEMO.startPos = position % DEMO.loopDur; }
  else if (state.track.kind === 'youtube') { if (ytReady) { ytPlayer.pauseVideo(); if (typeof position === 'number') ytPlayer.seekTo(position, true); } }
  else { audioEl.pause(); if (typeof position === 'number') { try { audioEl.currentTime = position; } catch (e) {} } }
  state.playing = false;
  updatePlayerUI();
}
function localStop() {
  localPause(0);
  if (state.track && state.track.kind === 'demo') DEMO.startPos = 0;
}
function localSeek(position) {
  if (!state.track) return;
  if (state.playing) localPlayAt(position, 0);
  else localPause(position);
}

/* ---------------- track lagana ---------------- */
function setTrackLocal(track) {
  localPause(0);
  state.track = track;
  state.playing = false;
  $('yt-wrap').hidden = !(track && track.kind === 'youtube');
  hideTransfer();
  if (!track) { updatePlayerUI(); return; }
  if (track.kind === 'youtube') {
    ensureYtPlayer(track.videoId);
    $('track-sub').textContent = 'YouTube se bajega — sab phone par ek saath';
  } else if (track.kind === 'audio') {
    mediaSrcForBlob = false;
    audioEl.src = track.url;
    audioEl.load();
    applyVolume();
    $('track-sub').textContent = 'Audio link se bajega — sab phone par ek saath';
  } else if (track.kind === 'demo') {
    DEMO.startPos = 0;
    $('track-sub').textContent = 'Test beat — sync check karne ke liye best hai';
  } else if (track.kind === 'file') {
    $('track-sub').textContent = 'Host ki file — phone-se-phone aa rahi hai';
    if (state.me.role === 'host' && state.localFile) {
      routeAudioElThroughCtx(true);
      if (state.guestFile.blobUrl) URL.revokeObjectURL(state.guestFile.blobUrl);
      state.guestFile.blobUrl = URL.createObjectURL(new Blob([state.localFile.buffer], { type: state.localFile.type || 'audio/mpeg' }));
      state.guestFile.fileId = track.fileId; state.guestFile.ready = true;
      audioEl.src = state.guestFile.blobUrl; audioEl.load(); applyVolume();
    } else if (state.guestFile.fileId === track.fileId && state.guestFile.ready) {
      // file pehle se aa chuki hai
    } else {
      requestFileFromHost(track);
    }
  }
  updatePlayerUI();
}
function updatePlayerUI() {
  const t = state.track;
  $('track-title').textContent = t ? t.title : 'Abhi koi gaana nahi chuna';
  if (!t) $('track-sub').textContent = state.me.role === 'host'
    ? 'Neeche se Demo Beat, YouTube, link ya apni file chuno'
    : 'Host gaana chune to yahan dikhega';
  $('viz').classList.toggle('playing', state.playing);
  $('btn-play').textContent = state.playing ? '⏸' : '▶';
}

/* ---------------- MQTT transport ---------------- */
function send(obj) {
  if (!state.client || !state.connected) return;
  obj.from = state.me.id;
  try { state.client.publish(TOPIC_PREFIX + state.room, JSON.stringify(obj), { qos: 0 }); } catch (e) {}
}
function connectTransport() {
  if (typeof mqtt === 'undefined') {
    setStatus('❌ Connection library load nahi hui', 'status-bad');
    playerMsg('Internet check karke page refresh karo.');
    return;
  }
  const url = BROKERS[state.brokerIdx % BROKERS.length];
  setStatus('⏳ Connect ho raha hai…', 'status-wait');
  let settled = false;
  const client = mqtt.connect(url, {
    clientId: 'bps_' + state.me.id + '_' + Math.random().toString(36).slice(2, 7),
    clean: true, reconnectPeriod: 0, connectTimeout: 7000, keepalive: 30
  });
  state.client = client;
  const failTimer = setTimeout(() => {
    if (!settled) { settled = true; try { client.end(true); } catch (e) {} tryNextBroker(); }
  }, 8000);

  client.on('connect', () => {
    settled = true; clearTimeout(failTimer);
    state.connected = true;
    client.subscribe(TOPIC_PREFIX + state.room, { qos: 0 }, () => {
      setStatus('✅ Jud gaye', 'status-ok');
      send({ type: 'hello', name: state.me.name, role: state.me.role });
      sendPresence();
      if (state.me.role === 'guest') sendPing();
    });
  });
  client.on('message', (topic, payload) => {
    let msg; try { msg = JSON.parse(payload.toString()); } catch (e) { return; }
    if (msg.from === state.me.id) return;
    if (msg.to && msg.to !== state.me.id) return;
    handleMessage(msg);
  });
  const onDown = () => {
    if (state.client !== client) return;
    const was = state.connected;
    state.connected = false;
    clearTimeout(failTimer);
    if (!state.room) return;
    setStatus('🔄 Connection toota — phir jud rahe hain…', 'status-wait');
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(() => {
      if (!state.room) return;
      if (was) connectTransport(); // wahi broker phir try
      else tryNextBroker();
    }, 1800);
  };
  client.on('close', onDown);
  client.on('error', () => { /* close bhi aayega */ });
}
function tryNextBroker() {
  state.brokerIdx++;
  if (state.brokerIdx >= BROKERS.length * 2) {
    setStatus('❌ Connect nahi ho pa raha', 'status-bad');
    playerMsg('Internet slow/band lag raha hai. Wi-Fi ya mobile data check karke thoda ruk kar phir try karo — app apne aap judne ki koshish karta rahega.');
    state.brokerIdx = 0;
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(() => { if (state.room) connectTransport(); }, 6000);
    return;
  }
  connectTransport();
}
function sendPresence() {
  send({ type: 'presence', name: state.me.name, role: state.me.role });
}

/* ---------------- clock sync (guest) ---------------- */
function sendPing() {
  if (state.me.role !== 'guest' || !state.hostId) return;
  send({ type: 'ping', to: state.hostId, t0: Date.now() });
}
function onPong(msg) {
  const t1 = Date.now();
  const rtt = t1 - msg.t0;
  if (rtt < 0 || rtt > 5000) return;
  const offset = msg.hostTime - (msg.t0 + t1) / 2;
  state.pingSamples.push({ rtt, offset });
  if (state.pingSamples.length > 8) state.pingSamples.shift();
  const best = state.pingSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
  state.clockOffset = best.offset;
  state.rtt = best.rtt;
  $('sync-status').textContent = 'Sync taiyaar • network fark ~' + Math.round(best.rtt / 2) + ' ms';
}

/* ---------------- message handling ---------------- */
function handleMessage(msg) {
  const now = Date.now();
  if (msg.type === 'hello' || msg.type === 'presence') {
    state.peers.set(msg.from, { name: msg.name || 'Phone', role: msg.role || 'guest', lastSeen: now });
    if (msg.role === 'host') {
      const newHost = state.hostId !== msg.from;
      state.hostId = msg.from;
      if (newHost && state.me.role === 'guest') { state.pingSamples = []; sendPing(); }
    }
    renderDevices();
    if (msg.type === 'hello' && state.me.role === 'host') {
      sendPresence();
      send({
        type: 'welcome', to: msg.from, hostId: state.me.id,
        track: state.track,
        playing: state.playing, position: currentPosition(), hostTime: Date.now()
      });
    }
    return;
  }
  if (msg.type === 'bye') {
    state.peers.delete(msg.from);
    if (msg.from === state.hostId && state.me.role === 'guest') {
      playerMsg('⚠️ Host room chhod gaya. Gaana ruk jayega — naya room banana padega.');
      localPause(currentPosition());
    }
    renderDevices();
    return;
  }
  if (msg.type === 'ping' && state.me.role === 'host') {
    send({ type: 'pong', to: msg.from, t0: msg.t0, hostTime: Date.now() });
    return;
  }
  if (msg.type === 'pong') { onPong(msg); return; }
  if (state.me.role !== 'guest') {
    if (msg.type === 'file-request') { serveFileToGuest(msg.from, msg.fileId); }
    if (msg.type === 'rtc-answer') { onRtcAnswer(msg); }
    if (msg.type === 'rtc-ice') { onRtcIce(msg); }
    if (msg.type === 'file-ready') toast('✅ Ek dost ke phone par file pahunch gayi');
    return;
  }
  // ---- guest ke liye host ke commands ----
  if (msg.type === 'welcome') {
    state.hostId = msg.hostId;
    state.pingSamples = []; sendPing();
    if (msg.track && (!state.track || JSON.stringify(msg.track) !== JSON.stringify(state.track))) {
      setTrackLocal(msg.track);
    }
    if (msg.playing && state.speakerOn) {
      const pos = msg.position + (hostNow() - msg.hostTime) / 1000;
      setTimeout(() => localPlayAt(Math.max(0, pos), 0), 600);
    }
    return;
  }
  if (msg.type === 'track') {
    setTrackLocal(msg.track);
    toast('🎵 Host ne gaana lagaya: ' + (msg.track ? msg.track.title : ''));
    return;
  }
  if (msg.type === 'play') {
    if (!state.track || JSON.stringify(msg.track) !== JSON.stringify(state.track)) setTrackLocal(msg.track);
    const delay = (msg.startAtHost - state.clockOffset) - Date.now();
    if (!state.speakerOn) {
      playerMsg('🔊 Host ne gaana chala diya hai — sunne ke liye upar "Speaker ON karo" dabao.');
      state._pendingPlay = msg;
      return;
    }
    playerMsg('');
    localPlayAt(msg.position, Math.max(0, delay));
    return;
  }
  if (msg.type === 'pause') { localPause(msg.position); return; }
  if (msg.type === 'stop') { localStop(); return; }
  if (msg.type === 'seek') {
    if (msg.playing && state.speakerOn) {
      const delay = (msg.startAtHost - state.clockOffset) - Date.now();
      localPlayAt(msg.position, Math.max(0, delay));
    } else localSeek(msg.position);
    return;
  }
  if (msg.type === 'sync') {
    if (!state.speakerOn || !state.track) return;
    if (msg.playing && !state.playing) {
      const pos = msg.position + (hostNow() - msg.hostTime) / 1000;
      localPlayAt(Math.max(0, pos), 0);
    } else if (!msg.playing && state.playing) {
      localPause(msg.position);
    } else if (msg.playing && state.playing) {
      const expected = msg.position + (hostNow() - msg.hostTime) / 1000;
      const drift = currentPosition() - expected;
      if (Math.abs(drift) > 0.35) localSeek(Math.max(0, expected));
    }
    return;
  }
  if (msg.type === 'rtc-offer') { onRtcOffer(msg); return; }
  if (msg.type === 'rtc-ice') { onRtcIce(msg); return; }
  if (msg.type === 'file-meta' || msg.type === 'file-chunk' || msg.type === 'file-done') { onMqttFileMessage(msg); return; }
}

/* ---------------- host commands ---------------- */
function hostBroadcastTrack() {
  send({ type: 'track', track: state.track });
}
function hostPlay() {
  if (!state.track) { toast('Pehle gaana chuno'); return; }
  ensureAudioCtx();
  const pos = currentPosition();
  const startAtHost = Date.now() + SCHEDULE_MS;
  send({ type: 'play', track: state.track, position: pos, startAtHost });
  localPlayAt(pos, SCHEDULE_MS);
  playerMsg('▶ Sab phone par ek saath shuru ho raha hai…');
  setTimeout(() => { if (state.playing) playerMsg(''); }, SCHEDULE_MS + 600);
}
function hostPause() {
  const pos = currentPosition();
  send({ type: 'pause', position: pos });
  localPause(pos);
}
function hostStop() {
  send({ type: 'stop' });
  localStop();
}
function hostSeek(pos) {
  if (state.playing) {
    const startAtHost = Date.now() + 1200;
    send({ type: 'seek', position: pos, playing: true, startAtHost });
    localPlayAt(pos, 1200);
  } else {
    send({ type: 'seek', position: pos, playing: false });
    localSeek(pos);
  }
}

/* ---------------- WebRTC file transfer (host file -> guest) ---------------- */
const RTC_CONFIG = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }] };
function showTransfer(label, pct, showRetry) {
  $('transfer-box').hidden = false;
  $('transfer-label').textContent = label;
  $('transfer-bar').style.width = Math.max(0, Math.min(100, pct)) + '%';
  $('btn-transfer-retry').hidden = !showRetry;
}
function hideTransfer() { $('transfer-box').hidden = true; }

function requestFileFromHost(track) {
  if (!state.hostId) {
    showTransfer('⏳ Host milne ka intezaar hai, phir file aayegi…', 0, false);
    const iv = setInterval(() => {
      if (state.hostId) { clearInterval(iv); requestFileFromHost(track); }
    }, 1000);
    setTimeout(() => clearInterval(iv), 30000);
    return;
  }
  state.guestFile.receiving = true;
  state.guestFile.ready = false;
  showTransfer('📥 Host se file mang rahe hain…', 0, false);
  send({ type: 'file-request', to: state.hostId, fileId: track.fileId });
  clearTimeout(state._fileTimeout);
  state._fileTimeout = setTimeout(() => {
    if (!state.guestFile.ready) {
      showTransfer('⚠️ File nahi aa payi. Dono phone par internet check karo, phir phir se try karo.', 0, true);
    }
  }, 90000);
}

async function serveFileToGuest(guestId, fileId) {
  if (!state.localFile || state.localFile.fileId !== fileId) return;
  closeRtcPeer(guestId);
  const pc = new RTCPeerConnection(RTC_CONFIG);
  const dc = pc.createDataChannel('file');
  dc.binaryType = 'arraybuffer';
  state.rtcPeers.set(guestId, { pc, dc });
  pc.onicecandidate = (e) => {
    if (e.candidate) send({ type: 'rtc-ice', to: guestId, candidate: e.candidate.toJSON() });
  };
  dc.onopen = async () => {
    const buf = state.localFile.buffer;
    dc.send(JSON.stringify({ kind: 'meta', name: state.localFile.name, size: buf.byteLength, mime: state.localFile.type || 'audio/mpeg', fileId }));
    const CHUNK = 16 * 1024;
    let offset = 0;
    showTransfer('📤 Doston ko file bhej rahe hain… 0%', 0, false);
    while (offset < buf.byteLength) {
      if (dc.readyState !== 'open') return;
      if (dc.bufferedAmount > 1024 * 1024) { await new Promise(r => setTimeout(r, 60)); continue; }
      const slice = buf.slice(offset, offset + CHUNK);
      dc.send(slice);
      offset += slice.byteLength;
      const pct = Math.round(offset / buf.byteLength * 100);
      showTransfer('📤 Doston ko file bhej rahe hain… ' + pct + '%', pct, false);
    }
    dc.send(JSON.stringify({ kind: 'done' }));
    showTransfer('✅ File bhej di gayi', 100, false);
    setTimeout(hideTransfer, 3500);
  };
  dc.onerror = () => showTransfer('⚠️ Ek dost ko file bhejne me dikkat aayi. Wo dost "Phir se Try Karo" dabaye.', 0, false);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  send({ type: 'rtc-offer', to: guestId, sdp: pc.localDescription.toJSON ? pc.localDescription.toJSON() : { type: offer.type, sdp: offer.sdp }, fileId });
  // Seedha phone-se-phone connection na bane (kuch network rok dete hain)
  // to file dusre raste (room wale connection) se bhej do — rukna nahi chahiye.
  setTimeout(() => {
    if (dc.readyState !== 'open' && state.localFile && state.localFile.fileId === fileId) {
      mqttFileTransfer(guestId, fileId);
    }
  }, 12000);
}

async function mqttFileTransfer(guestId, fileId) {
  if (!state.localFile || state.localFile.fileId !== fileId) return;
  const buf = state.localFile.buffer;
  const CHUNK = 48 * 1024;
  const total = Math.ceil(buf.byteLength / CHUNK);
  send({ type: 'file-meta', to: guestId, fileId, name: state.localFile.name, size: buf.byteLength, mime: state.localFile.type || 'audio/mpeg', totalChunks: total });
  for (let i = 0; i < total; i++) {
    const slice = new Uint8Array(buf.slice(i * CHUNK, (i + 1) * CHUNK));
    let bin = '';
    for (let j = 0; j < slice.length; j += 8192) {
      bin += String.fromCharCode.apply(null, slice.subarray(j, j + 8192));
    }
    send({ type: 'file-chunk', to: guestId, fileId, idx: i, data: btoa(bin) });
    const pct = Math.round((i + 1) / total * 100);
    showTransfer('📤 Seedha connection nahi bana — dusre raste se file bhej rahe hain… ' + pct + '%', pct, false);
    await new Promise(r => setTimeout(r, 25));
  }
  send({ type: 'file-done', to: guestId, fileId });
  showTransfer('✅ File bhej di gayi', 100, false);
  setTimeout(hideTransfer, 3500);
}

const mqttFileRx = { fileId: null, meta: null, chunks: [], got: 0 };
function onMqttFileMessage(msg) {
  if (msg.type === 'file-meta') {
    mqttFileRx.fileId = msg.fileId;
    mqttFileRx.meta = msg;
    mqttFileRx.chunks = new Array(msg.totalChunks);
    mqttFileRx.got = 0;
    showTransfer('📥 File aa rahi hai: ' + msg.name + ' — 0%', 0, false);
  } else if (msg.type === 'file-chunk' && mqttFileRx.meta && msg.fileId === mqttFileRx.fileId) {
    if (!mqttFileRx.chunks[msg.idx]) {
      const bin = atob(msg.data);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      mqttFileRx.chunks[msg.idx] = arr;
      mqttFileRx.got++;
      const pct = Math.round(mqttFileRx.got / mqttFileRx.meta.totalChunks * 100);
      showTransfer('📥 File aa rahi hai: ' + mqttFileRx.meta.name + ' — ' + pct + '%', pct, false);
    }
  } else if (msg.type === 'file-done' && mqttFileRx.meta && msg.fileId === mqttFileRx.fileId) {
    if (mqttFileRx.got < mqttFileRx.meta.totalChunks) {
      showTransfer('⚠️ File adhoori aayi. "Phir se Try Karo" dabao.', 0, true);
      return;
    }
    const blob = new Blob(mqttFileRx.chunks, { type: mqttFileRx.meta.mime });
    if (state.guestFile.blobUrl) URL.revokeObjectURL(state.guestFile.blobUrl);
    state.guestFile.blobUrl = URL.createObjectURL(blob);
    state.guestFile.fileId = mqttFileRx.fileId;
    state.guestFile.ready = true;
    state.guestFile.receiving = false;
    clearTimeout(state._fileTimeout);
    routeAudioElThroughCtx(true);
    audioEl.src = state.guestFile.blobUrl;
    audioEl.load();
    applyVolume();
    showTransfer('✅ File aa gayi! Host play kare to bajegi.', 100, false);
    setTimeout(hideTransfer, 3500);
    send({ type: 'file-ready', to: state.hostId, fileId: mqttFileRx.fileId });
  }
}

async function onRtcOffer(msg) {
  closeRtcPeer(msg.from);
  const pc = new RTCPeerConnection(RTC_CONFIG);
  state.rtcPeers.set(msg.from, { pc });
  pc.onicecandidate = (e) => {
    if (e.candidate) send({ type: 'rtc-ice', to: msg.from, candidate: e.candidate.toJSON() });
  };
  let meta = null, chunks = [], received = 0;
  pc.ondatachannel = (e) => {
    const dc = e.channel;
    dc.binaryType = 'arraybuffer';
    dc.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        const m = JSON.parse(ev.data);
        if (m.kind === 'meta') {
          meta = m; chunks = []; received = 0;
          showTransfer('📥 File aa rahi hai: ' + m.name + ' — 0%', 0, false);
        } else if (m.kind === 'done' && meta) {
          const blob = new Blob(chunks, { type: meta.mime });
          if (state.guestFile.blobUrl) URL.revokeObjectURL(state.guestFile.blobUrl);
          state.guestFile.blobUrl = URL.createObjectURL(blob);
          state.guestFile.fileId = meta.fileId;
          state.guestFile.ready = true;
          state.guestFile.receiving = false;
          clearTimeout(state._fileTimeout);
          routeAudioElThroughCtx(true);
          audioEl.src = state.guestFile.blobUrl;
          audioEl.load();
          applyVolume();
          showTransfer('✅ File aa gayi! Host play kare to bajegi.', 100, false);
          setTimeout(hideTransfer, 3500);
          send({ type: 'file-ready', to: msg.from, fileId: meta.fileId });
          // agar host pehle se baja raha hai to sync message se jud jayega
          if (state._pendingPlay && state.speakerOn) {
            const p = state._pendingPlay; state._pendingPlay = null;
            const pos = p.position + (hostNow() - (p.startAtHost - SCHEDULE_MS)) / 1000;
            localPlayAt(Math.max(0, pos), 0);
          }
        }
      } else {
        chunks.push(ev.data);
        received += ev.data.byteLength;
        if (meta && meta.size) {
          const pct = Math.round(received / meta.size * 100);
          showTransfer('📥 File aa rahi hai: ' + meta.name + ' — ' + pct + '%', pct, false);
        }
      }
    };
    dc.onerror = () => showTransfer('⚠️ File aane me dikkat hui. Phir se try karo.', 0, true);
  };
  await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  send({ type: 'rtc-answer', to: msg.from, sdp: { type: answer.type, sdp: answer.sdp } });
}
async function onRtcAnswer(msg) {
  const peer = state.rtcPeers.get(msg.from);
  if (peer && peer.pc) { try { await peer.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp)); } catch (e) {} }
}
async function onRtcIce(msg) {
  const peer = state.rtcPeers.get(msg.from);
  if (peer && peer.pc && msg.candidate) {
    try { await peer.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch (e) {}
  }
}
function closeRtcPeer(id) {
  const peer = state.rtcPeers.get(id);
  if (peer) { try { peer.pc.close(); } catch (e) {} state.rtcPeers.delete(id); }
}

/* ---------------- devices list ---------------- */
function renderDevices() {
  const list = $('device-list');
  const items = [{ id: state.me.id, name: state.me.name, role: state.me.role, me: true }];
  state.peers.forEach((p, id) => items.push({ id, name: p.name, role: p.role }));
  items.sort((a, b) => (a.role === 'host' ? -1 : b.role === 'host' ? 1 : 0));
  $('device-count').textContent = items.length;
  list.innerHTML = items.map(d =>
    '<li><span class="device-dot"></span><span class="device-name">' +
    escapeHtml(d.name) + '</span>' +
    (d.role === 'host' ? '<span class="badge badge-host">HOST</span>' : '') +
    (d.me ? '<span class="badge badge-me">YE PHONE</span>' : '') +
    '</li>').join('');
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------------- room join/leave ---------------- */
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      state.wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch (e) { /* kuch phone par nahi milta — screen timeout badha lena */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.room) requestWakeLock();
});

function enterRoom(code, role) {
  state.room = code;
  state.me.role = role;
  state.joinTime = Date.now();
  state.hostWarned = false;
  state.peers.clear();
  state.hostId = role === 'host' ? state.me.id : null;
  state.brokerIdx = 0;
  $('screen-home').hidden = true;
  $('screen-room').hidden = false;
  $('room-code').textContent = code;
  $('host-controls').hidden = role !== 'host';
  $('host-sources').hidden = role !== 'host';
  $('guest-speaker').hidden = role !== 'guest';
  state.speakerOn = role === 'host';
  $('sync-status').textContent = role === 'host' ? 'Tum host ho — gaana tum chalaoge' : '';
  history.replaceState(null, '', '?room=' + code);
  // QR
  const qr = $('qr-box'); qr.innerHTML = '';
  try { new QRCode(qr, { text: roomLink(), width: 104, height: 104, correctLevel: QRCode.CorrectLevel.M }); } catch (e) {}
  renderDevices();
  updatePlayerUI();
  requestWakeLock();
  connectTransport();
  window.scrollTo(0, 0);
}
function leaveRoom() {
  send({ type: 'bye' });
  localPause(0);
  if (state.client) { try { state.client.end(true); } catch (e) {} state.client = null; }
  state.room = null; state.connected = false; state.track = null; state.hostId = null;
  state.rtcPeers.forEach((p, id) => closeRtcPeer(id));
  if (state.wakeLock) { try { state.wakeLock.release(); } catch (e) {} state.wakeLock = null; }
  $('screen-room').hidden = true;
  $('screen-home').hidden = false;
  history.replaceState(null, '', location.pathname);
}

/* ---------------- timers: presence, ping, sync, seek UI ---------------- */
setInterval(() => {
  if (!state.room || !state.connected) return;
  sendPresence();
  const now = Date.now();
  let changed = false;
  state.peers.forEach((p, id) => {
    if (now - p.lastSeen > 11000) { state.peers.delete(id); changed = true; }
  });
  if (changed) renderDevices();
  if (state.me.role === 'guest') {
    sendPing();
    if (!state.hostId && !state.hostWarned && now - state.joinTime > 8000) {
      state.hostWarned = true;
      playerMsg('⚠️ Host nahi mila. Code sahi hai? Host ne room khula rakha hai? Host ke room banane ke baad hi join hoga.');
    }
  }
  if (state.me.role === 'host' && state.track) {
    send({ type: 'sync', playing: state.playing, position: currentPosition(), hostTime: Date.now() });
  }
}, 3000);

setInterval(() => {
  if (!state.room || state.me.role !== 'host') return;
  const dur = currentDuration(), pos = currentPosition();
  const seek = $('seek');
  if (document.activeElement !== seek) {
    seek.max = dur > 0 ? dur : 100;
    seek.value = pos;
  }
  $('time-cur').textContent = fmtTime(pos);
  $('time-dur').textContent = fmtTime(dur);
}, 500);

audioEl.addEventListener('ended', () => {
  if (state.me.role === 'host') hostStop();
  else { state.playing = false; updatePlayerUI(); }
});

/* ---------------- UI wiring ---------------- */
function getName() {
  let name = $('device-name').value.trim();
  if (!name) name = 'Mera phone';
  localStorage.setItem('bps-name', name);
  return name;
}
$('device-name').value = localStorage.getItem('bps-name') || '';

const urlRoom = new URLSearchParams(location.search).get('room');
if (urlRoom && /^\d{6}$/.test(urlRoom)) {
  $('join-code').value = urlRoom;
  toast('Room code mil gaya — naam likh kar "Join Karo" dabao 🎉', 4200);
}

$('btn-create').addEventListener('click', () => {
  state.me.name = getName();
  ensureAudioCtx(); // host ka audio unlock (tap se)
  const code = String(Math.floor(100000 + Math.random() * 900000));
  enterRoom(code, 'host');
  toast('Room ban gaya! Link doston ko bhejo 🎉');
});
$('btn-join').addEventListener('click', () => {
  const code = $('join-code').value.trim();
  const err = $('home-error');
  if (!/^\d{6}$/.test(code)) {
    err.textContent = 'Sahi 6-digit room code dalo, jaise 482913.';
    err.hidden = false;
    return;
  }
  err.hidden = true;
  state.me.name = getName();
  enterRoom(code, 'guest');
});
$('join-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-join').click(); });
$('btn-leave').addEventListener('click', leaveRoom);

$('btn-copy').addEventListener('click', async () => {
  const link = roomLink();
  try { await navigator.clipboard.writeText(link); toast('🔗 Link copy ho gaya — doston ko bhej do'); }
  catch (e) {
    const ta = document.createElement('textarea');
    ta.value = link; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('🔗 Link copy ho gaya'); }
    catch (e2) { toast('Link: ' + link, 6000); }
    ta.remove();
  }
});
$('btn-whatsapp').addEventListener('click', () => {
  const text = '🎉 Bluetooth Party Speaker room me aao! Link kholo, naam likho, Join karo — gaana tumhare phone par bhi ek saath bajega. Install kuch nahi karna.\nRoom code: ' + state.room + '\n' + roomLink();
  window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank');
});

$('btn-speaker-on').addEventListener('click', () => {
  ensureAudioCtx();
  // silent unlock beep (bahut halki)
  if (actx) {
    const o = actx.createOscillator(), g = actx.createGain();
    g.gain.value = 0.0001; o.connect(g); g.connect(actx.destination);
    o.start(); o.stop(actx.currentTime + 0.05);
  }
  state.speakerOn = true;
  $('guest-speaker').hidden = true;
  toast('🔊 Speaker ON hai — host ka gaana yahan bajega');
  if (state._pendingPlay) {
    const p = state._pendingPlay; state._pendingPlay = null;
    const delay = (p.startAtHost - state.clockOffset) - Date.now();
    if (delay > 0) localPlayAt(p.position, delay);
    else localPlayAt(Math.max(0, p.position - delay / 1000), 0);
    playerMsg('');
  }
});

$('btn-play').addEventListener('click', () => {
  if (state.playing) hostPause(); else hostPlay();
});
$('btn-stop').addEventListener('click', hostStop);
$('btn-restart').addEventListener('click', () => hostSeek(0));
$('seek').addEventListener('change', (e) => hostSeek(parseFloat(e.target.value) || 0));

/* tabs */
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.tab-panel').forEach(p => { p.hidden = p.dataset.panel !== tab.dataset.tab; });
  });
});
function sourceError(msg) {
  const el = $('source-error');
  el.textContent = msg || '';
  el.hidden = !msg;
}
$('btn-demo').addEventListener('click', () => {
  sourceError('');
  setTrackLocal({ kind: 'demo', title: '🥁 Demo Beat (test)' });
  hostBroadcastTrack();
  toast('Demo Beat lag gaya — ▶ dabao, sab phone ek saath bajenge');
});
$('btn-yt').addEventListener('click', () => {
  const url = $('yt-url').value.trim();
  const id = extractYouTubeId(url);
  if (!id) { sourceError('Ye YouTube link samajh nahi aaya. Video ka link pura paste karo, jaise https://youtu.be/xxxx'); return; }
  sourceError('');
  setTrackLocal({ kind: 'youtube', title: '▶ YouTube Gaana', videoId: id });
  hostBroadcastTrack();
  playerMsg('YouTube video sab phone par load ho raha hai — 5-10 second ruk kar ▶ dabana.');
});
$('btn-audio-url').addEventListener('click', () => {
  const url = $('audio-url').value.trim();
  if (!/^https?:\/\/.+/i.test(url)) { sourceError('Sahi audio link dalo (https:// se shuru hone wala MP3 link).'); return; }
  sourceError('');
  const name = decodeURIComponent(url.split('/').pop().split('?')[0] || 'Audio Link');
  setTrackLocal({ kind: 'audio', title: '🎵 ' + name, url });
  hostBroadcastTrack();
  toast('Audio link lag gaya — ▶ dabao');
});
$('audio-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > MAX_FILE) {
    sourceError('File bahut badi hai (' + (file.size / 1048576).toFixed(1) + ' MB). Max 25 MB ki file chuno — chhoti file doston tak jaldi pahunchegi.');
    return;
  }
  sourceError('');
  const buffer = await file.arrayBuffer();
  const fileId = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  state.localFile = { fileId, name: file.name, size: file.size, type: file.type, buffer };
  setTrackLocal({ kind: 'file', title: '🎵 ' + file.name, fileId, fileName: file.name, size: file.size });
  hostBroadcastTrack();
  toast('File lag gayi — doston ke phone par ja rahi hai. Sab par "File aa gayi" aane ke baad ▶ dabana.');
});
$('btn-transfer-retry').addEventListener('click', () => {
  if (state.track && state.track.kind === 'file') requestFileFromHost(state.track);
});

/* volume / channel */
$('volume').addEventListener('input', (e) => {
  state.volume = parseInt(e.target.value, 10) / 100;
  state.muted = false;
  applyVolume();
});
$('btn-mute').addEventListener('click', () => {
  state.muted = !state.muted;
  applyVolume();
});
document.querySelectorAll('#channel-seg button').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#channel-seg button').forEach(b => b.classList.toggle('active', b === btn));
    state.channel = parseInt(btn.dataset.ch, 10);
    ensureAudioCtx();
    applyVolume();
    if (state.track && state.track.kind === 'youtube') {
      toast('Note: YouTube par Left/Right kaam nahi karta — Demo Beat ya file par chalega.');
    }
  });
});
applyVolume();

/* PWA service worker (network-first, taaki update turant mile) */
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

/* test hook (headless verification ke liye) */
window.__bps = { state, extractYouTubeId, currentPosition, currentDuration, hostPlay, hostPause, setTrackLocal };
