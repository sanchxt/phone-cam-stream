import { createPicture } from './picture.js';

const api = window.api;
const settings = api.settings();
const $ = (id) => document.getElementById(id);
const picture = createPicture($('processed'), () => blurFailed());

const FORMAT_NV12 = 0;
const FORMAT_I420 = 1;
const ORIENTATION_EXTENSION = 'urn:3gpp:video-orientation';
const CABLE_PATTERN = /cable input|voicemeeter/i;
const COLOR = ['brightness', 'contrast', 'saturation', 'warmth', 'tint'];

let socket = null;
let socketRetry = 0;
let iceServers = [];
let pc = null;
let session = null;
let pendingCandidates = [];
let signalQueue = Promise.resolve();
let pump = 0;
let lastFrameAt = 0;
let scratch = new Uint8Array(0);
let placeholder = null;
let phoneTrack = null;
let phoneRoute = null;
let micRoute = null;
let lastStats = null;
let suggestedDelay = 0;
let toastTimer = 0;
let phoneTurns = 0;
let pairingOpen = false;
let phoneZoom = null;
let zoomTimer = 0;
let zoomTouchedAt = 0;
let effects = false;
let effectsBroken = false;
let blurReady = false;
let windowVisible = true;

function save(patch) {
  Object.assign(settings, patch);
  api.saveSettings(patch);
}

function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), 2500);
}

function setStatus(text, state) {
  $('status').textContent = text;
  $('dot').className = `dot ${state || ''}`;
}

function newRoom() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_');
}

function serverBase() {
  return settings.server.replace(/\/+$/, '');
}

function pairingLink() {
  return `${serverBase()}/#${settings.room}`;
}

async function showPairing() {
  $('qr').src = await api.qr(pairingLink());
}

// ---------- frames to the virtual camera ----------

function turns() {
  return (phoneTurns + settings.rotate) & 3;
}

function frameFlags() {
  return (settings.mirror ? 1 : 0) | (settings.fill ? 2 : 0) | (turns() << 2);
}

function pictureOptions() {
  return {
    zoom: phoneZoom ? 1 : settings.zoom,
    turns: turns(),
    sharpen: settings.sharpen / 100,
    blur: settings.blur && blurReady ? settings.blurAmount / 100 : 0,
    look: settings.look,
    brightness: settings.brightness / 100,
    contrast: settings.contrast / 100,
    saturation: settings.saturation / 100,
    warmth: settings.warmth / 100,
    tint: settings.tint / 100,
  };
}

// Frames only take the slower route through the GPU while something actually changes the picture.
function showPicture() {
  const options = pictureOptions();
  const graded = options.look !== 'none' || COLOR.some((key) => settings[key] !== 0);
  effects = !effectsBroken && (options.zoom > 1 || options.sharpen > 0 || options.blur > 0 || graded);
  $('preview').hidden = effects;
  $('processed').hidden = !effects;
  $('resetColor').hidden = !graded;
  for (const element of [$('preview'), $('processed')]) {
    element.classList.toggle('sideways', turns() % 2 === 1);
    element.style.transform = `translate(-50%, -50%) scaleX(${settings.mirror ? -1 : 1}) rotate(${turns() * 90}deg)`;
  }
  $('rotateValue').textContent = `${settings.rotate * 90}°`;
}

function showZoom() {
  const slider = $('zoom');
  const range = phoneZoom || { min: 1, max: 4, step: 0.05, value: settings.zoom };
  Object.assign(slider, { min: range.min, max: range.max, step: range.step, value: range.value });
  // Some cameras count zoom from 100 rather than 1.
  const times = range.min >= 10 ? range.value / range.min : range.value;
  $('zoomValue').textContent = `${times.toFixed(1)}×`;
  $('zoomHint').textContent = phoneZoom ? 'Phone camera' : 'Digital crop';
}

function onZoom() {
  const value = Number($('zoom').value);
  if (phoneZoom) {
    phoneZoom.value = value;
    zoomTouchedAt = performance.now();
    zoomTimer ||= setTimeout(() => {
      zoomTimer = 0;
      if (phoneZoom && session) signal({ kind: 'control', session, zoom: phoneZoom.value });
    }, 100);
  } else {
    save({ zoom: value });
  }
  showZoom();
  showPicture();
}

function onPhoneZoom(zoom) {
  const usable = zoom && [zoom.min, zoom.max, zoom.value].every(Number.isFinite) && zoom.max > zoom.min;
  if (!usable) phoneZoom = null;
  else {
    // While the slider here is being dragged, the phone's reports lag behind it.
    const dragging = phoneZoom && performance.now() - zoomTouchedAt < 1000;
    const value = dragging ? phoneZoom.value : Math.min(zoom.max, Math.max(zoom.min, zoom.value));
    phoneZoom = { min: zoom.min, max: zoom.max, step: zoom.step > 0 ? zoom.step : 0.1, value };
  }
  showZoom();
  showPicture();
}

async function startBlur() {
  $('blurAmountRow').hidden = !settings.blur;
  showPicture();
  if (!settings.blur || blurReady) return;
  try {
    await picture.loadBlur(api.blurFiles);
    blurReady = true;
  } catch (error) {
    console.error(error);
    blurFailed();
  }
  showPicture();
}

function blurFailed() {
  blurReady = false;
  $('effectsWarning').textContent = 'Background blur could not be started on this PC.';
  $('effectsWarning').hidden = false;
  showPicture();
}

function effectsFailed() {
  effectsBroken = true;
  $('effectsWarning').textContent = "Effects need a graphics card this PC does not have, so the picture is sent as it is.";
  $('effectsWarning').hidden = false;
  showPicture();
}

function showOverlay() {
  const live = performance.now() - lastFrameAt < 1500;
  $('empty').hidden = live && !pairingOpen;
  $('showPairing').textContent = pairingOpen ? 'Hide QR code' : 'Show QR code';
  $('showPairing').disabled = !live;
  return live;
}

function rgbaToNV12(rgba, width, height, out) {
  const cw = (width + 1) >> 1;
  const chromaStart = width * height;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = rgba[i];
      const g = rgba[i + 1];
      const b = rgba[i + 2];
      out[y * width + x] = (66 * r + 129 * g + 25 * b + 4224) >> 8;
      if (!(y & 1) && !(x & 1)) {
        const c = chromaStart + (y >> 1) * cw * 2 + (x >> 1) * 2;
        out[c] = (-38 * r - 74 * g + 112 * b + 32896) >> 8;
        out[c + 1] = (112 * r - 94 * g - 18 * b + 32896) >> 8;
      }
    }
  }
}

function frameBytes(width, height) {
  return width * height + 2 * ((width + 1) >> 1) * ((height + 1) >> 1);
}

function buildPlaceholder() {
  const width = 1280;
  const height = 720;
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  const gradient = context.createRadialGradient(width / 2, 160, 40, width / 2, 300, 760);
  gradient.addColorStop(0, '#1f1f23');
  gradient.addColorStop(1, '#09090b');
  context.fillStyle = gradient;
  context.fillRect(0, 0, width, height);
  context.textAlign = 'center';
  context.fillStyle = '#fafafa';
  context.font = '600 52px "Segoe UI", sans-serif';
  context.fillText('Phone Cam Stream', width / 2, 340);
  context.fillStyle = '#a1a1aa';
  context.font = '30px "Segoe UI", sans-serif';
  context.fillText('Waiting for the phone to connect', width / 2, 400);
  const bytes = new Uint8Array(frameBytes(width, height));
  rgbaToNV12(context.getImageData(0, 0, width, height).data, width, height, bytes);
  placeholder = { width, height, bytes };
}

function sendPlaceholder() {
  if (performance.now() - lastFrameAt < 1500 || !api.frames.wanted()) return;
  if (!placeholder) buildPlaceholder();
  api.frames.send({ flags: 0, format: FORMAT_NV12, width: placeholder.width, height: placeholder.height }, placeholder.bytes);
}

async function sendFrame(frame) {
  const width = frame.visibleRect.width;
  const height = frame.visibleRect.height;
  const cw = (width + 1) >> 1;
  const ch = (height + 1) >> 1;
  const size = frameBytes(width, height);
  if (scratch.byteLength !== size) scratch = new Uint8Array(size);

  let format = FORMAT_NV12;
  if (frame.format === 'NV12') {
    await frame.copyTo(scratch, {
      layout: [
        { offset: 0, stride: width },
        { offset: width * height, stride: cw * 2 },
      ],
    });
  } else if (frame.format === 'I420') {
    format = FORMAT_I420;
    await frame.copyTo(scratch, {
      layout: [
        { offset: 0, stride: width },
        { offset: width * height, stride: cw },
        { offset: width * height + cw * ch, stride: cw },
      ],
    });
  } else {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(frame, 0, 0);
    rgbaToNV12(context.getImageData(0, 0, width, height).data, width, height, scratch);
  }
  api.frames.send({ flags: frameFlags(), format, width, height }, scratch);
}

async function startVideo(track) {
  const id = ++pump;
  $('preview').srcObject = new MediaStream([track]);
  const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 2 }).readable.getReader();
  while (id === pump) {
    const { value: frame, done } = await reader.read();
    if (done) break;
    try {
      lastFrameAt = performance.now();
      const wanted = api.frames.wanted();
      if (effects && (wanted || windowVisible)) {
        const result = picture.render(frame, pictureOptions(), wanted, windowVisible);
        if (!result) {
          effectsFailed();
          if (wanted) await sendFrame(frame);
        } else if (result.bytes) {
          api.frames.send({ flags: frameFlags(), format: FORMAT_NV12, width: result.width, height: result.height }, result.bytes);
        }
      } else if (wanted) {
        await sendFrame(frame);
      }
    } catch (error) {
      console.error(error);
    } finally {
      frame.close();
    }
  }
  reader.cancel().catch(() => {});
}

// ---------- audio ----------

function closeRoute(route) {
  if (!route) return;
  route.capture?.getTracks().forEach((track) => track.stop());
  route.context.close().catch(() => {});
}

function openRoute(stream, sinkId, delayMs) {
  const context = new AudioContext({ latencyHint: 'interactive', sinkId: sinkId === 'default' ? '' : sinkId });
  const delay = context.createDelay(1);
  delay.delayTime.value = delayMs / 1000;
  context.createMediaStreamSource(stream).connect(delay).connect(context.destination);
  return { context, delay };
}

function setRouteDelay(route, delayMs) {
  route?.delay.delayTime.setTargetAtTime(delayMs / 1000, route.context.currentTime, 0.05);
}

function buildPhoneAudio() {
  closeRoute(phoneRoute);
  phoneRoute = null;
  if (!phoneTrack || settings.phoneAudioOut === 'off') return;
  try {
    const stream = new MediaStream([phoneTrack]);
    $('phoneAudioTap').srcObject = stream;
    phoneRoute = openRoute(stream, settings.phoneAudioOut, settings.phoneAudioDelay);
  } catch {
    toast('That audio output could not be opened.');
  }
}

async function buildMicDelay() {
  closeRoute(micRoute);
  micRoute = null;
  $('micDelayBody').hidden = !settings.micDelayOn;
  $('micWarning').hidden = true;
  if (!settings.micDelayOn) return;

  const output = $('micOut').selectedOptions[0];
  if (!settings.micOut || !output || output.value !== settings.micOut) {
    $('micWarning').textContent = 'Choose where to send the delayed microphone. It should be a virtual audio cable.';
    $('micWarning').hidden = false;
    return;
  }
  if (!CABLE_PATTERN.test(output.textContent)) {
    $('micWarning').textContent = 'That looks like speakers or headphones, so you would hear yourself. Pick a virtual audio cable instead.';
    $('micWarning').hidden = false;
  }

  try {
    const capture = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: settings.micIn === 'default' ? undefined : { exact: settings.micIn },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    micRoute = { ...openRoute(capture, settings.micOut, settings.micDelay), capture };
  } catch {
    $('micWarning').textContent = 'The microphone could not be opened.';
    $('micWarning').hidden = false;
  }
}

function fillSelect(select, fixed, devices, value) {
  select.replaceChildren(...fixed.map(([id, label]) => new Option(label, id)), ...devices.map((device) => new Option(device.label, device.deviceId)));
  select.value = [...select.options].some((option) => option.value === value) ? value : fixed[0][0];
}

async function listAudioDevices() {
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (device) => device.label && device.deviceId !== 'default' && device.deviceId !== 'communications'
  );
  const outputs = devices.filter((device) => device.kind === 'audiooutput');
  const inputs = devices.filter((device) => device.kind === 'audioinput');
  fillSelect($('phoneAudioOut'), [['off', 'Off'], ['default', 'Default speakers']], outputs, settings.phoneAudioOut);
  fillSelect($('micIn'), [['default', 'Default microphone']], inputs, settings.micIn);
  fillSelect($('micOut'), [['', 'Choose an output']], outputs, settings.micOut);
  $('cableNote').hidden = outputs.some((device) => CABLE_PATTERN.test(device.label));
}

// ---------- connection ----------

function signal(data) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'signal', data }));
}

function closePeer() {
  pump++;
  if (pc) {
    pc.ontrack = pc.onicecandidate = pc.onconnectionstatechange = null;
    pc.close();
  }
  pc = null;
  session = null;
  pendingCandidates = [];
  phoneTrack = null;
  lastStats = null;
  lastFrameAt = 0;
  phoneTurns = 0;
  phoneZoom = null;
  pairingOpen = false;
  buildPhoneAudio();
  $('preview').srcObject = null;
  $('stats').hidden = true;
  showZoom();
  showPicture();
  showOverlay();
}

function createPeer(id) {
  closePeer();
  session = id;
  pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  const active = pc;
  pc.onicecandidate = (event) => event.candidate && signal({ kind: 'candidate', session: id, candidate: event.candidate.toJSON() });
  pc.ontrack = (event) => {
    try {
      event.receiver.jitterBufferTarget = 0;
    } catch {}
    if (event.track.kind === 'video') startVideo(event.track);
    else {
      phoneTrack = event.track;
      buildPhoneAudio();
    }
  };
  pc.onconnectionstatechange = () => {
    if (pc !== active) return;
    if (pc.connectionState === 'connected') setStatus('Live', 'live');
    else if (pc.connectionState === 'connecting') setStatus('Phone connecting', '');
    else if (pc.connectionState === 'failed') {
      closePeer();
      setStatus('Connection lost. Waiting for phone', '');
    }
  };
}

async function onSignal(data) {
  if (data.kind === 'offer') {
    if (data.session !== session) createPeer(data.session);
    await pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });

    // Without this the phone may send sideways pixels plus a rotation flag; dropping it makes the phone rotate them itself.
    for (const transceiver of pc.getTransceivers()) {
      const extensions = transceiver.getHeaderExtensionsToNegotiate?.();
      if (!extensions) continue;
      for (const extension of extensions) if (extension.uri === ORIENTATION_EXTENSION) extension.direction = 'stopped';
      try {
        transceiver.setHeaderExtensionsToNegotiate(extensions);
      } catch {}
    }

    const answer = await pc.createAnswer();
    const sdp = answer.sdp.replace(new RegExp(`a=extmap:\\d+ ${ORIENTATION_EXTENSION}\\r\\n`, 'g'), '');
    await pc.setLocalDescription({ type: 'answer', sdp });
    signal({ kind: 'answer', session, sdp: pc.localDescription.sdp });
    for (const candidate of pendingCandidates.splice(0)) await pc.addIceCandidate(candidate).catch(() => {});
  } else if (data.kind === 'candidate' && pc && data.session === session) {
    if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
    else pendingCandidates.push(data.candidate);
  } else if (data.kind === 'state' && data.session === session) {
    phoneTurns = (Math.round(Number(data.rotation) / 90) || 0) & 3;
    onPhoneZoom(data.zoom);
  }
}

async function connect() {
  const previous = socket;
  socket = null;
  previous?.close();
  closePeer();
  setStatus('Connecting to the pairing server', '');

  const base = serverBase();
  iceServers = await fetch(`${base}/config.json`)
    .then((response) => response.json())
    .then((config) => config.iceServers || [])
    .catch(() => []);

  const active = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`);
  socket = active;
  active.onopen = () => {
    socketRetry = 0;
    active.send(JSON.stringify({ type: 'join', room: settings.room, role: 'desktop' }));
  };
  active.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.type === 'joined') setStatus(message.peer ? 'Phone found' : 'Waiting for phone', '');
    else if (message.type === 'peer') {
      if (!message.present) closePeer();
      setStatus(message.present ? 'Phone found' : 'Waiting for phone', '');
    } else if (message.type === 'signal') {
      signalQueue = signalQueue.then(() => onSignal(message.data)).catch((error) => console.error(error));
    }
  };
  active.onclose = (event) => {
    if (socket !== active) return;
    if (event.code === 4001) return setStatus('Opened in another window', 'bad');
    if (pc?.connectionState !== 'connected') setStatus('Cannot reach the pairing server. Retrying', 'bad');
    socketRetry = Math.min(socketRetry + 1, 5);
    setTimeout(() => socket === active && connect(), socketRetry * 1000);
  };
}

async function pollStats() {
  const live = showOverlay();
  if (!pc || pc.connectionState !== 'connected') return;

  const report = await pc.getStats();
  let inbound = null;
  let rtt = 0;
  const codecs = {};
  report.forEach((entry) => {
    if (entry.type === 'inbound-rtp' && entry.kind === 'video') inbound = entry;
    else if (entry.type === 'codec') codecs[entry.id] = entry.mimeType;
    else if (entry.type === 'candidate-pair' && entry.nominated && entry.currentRoundTripTime != null) rtt = entry.currentRoundTripTime;
  });
  if (!inbound) return;

  const parts = [];
  if (inbound.frameWidth) parts.push(`${inbound.frameWidth}×${inbound.frameHeight}`);
  if (inbound.framesPerSecond != null) parts.push(`${Math.round(inbound.framesPerSecond)} fps`);
  if (lastStats) {
    const seconds = (inbound.timestamp - lastStats.timestamp) / 1000;
    if (seconds > 0) parts.push(`${(((inbound.bytesReceived - lastStats.bytesReceived) * 8) / seconds / 1e6).toFixed(1)} Mbps`);

    const emitted = inbound.jitterBufferEmittedCount - lastStats.jitterBufferEmittedCount;
    const decoded = inbound.framesDecoded - lastStats.framesDecoded;
    if (emitted > 0 && decoded > 0) {
      const buffer = ((inbound.jitterBufferDelay - lastStats.jitterBufferDelay) / emitted) * 1000;
      const decode = ((inbound.totalDecodeTime - lastStats.totalDecodeTime) / decoded) * 1000;
      const frameTime = 1000 / Math.max(inbound.framesPerSecond || 30, 1);
      const estimate = buffer + decode + rtt * 500 + 60 + frameTime + (effects ? picture.cost() : 0);
      suggestedDelay = suggestedDelay ? suggestedDelay * 0.8 + estimate * 0.2 : estimate;
      const rounded = Math.round(suggestedDelay / 5) * 5;
      parts.push(`~${rounded} ms delay`);
      $('suggestion').textContent = `Suggested delay: about ${rounded} ms.`;
      $('useSuggestion').hidden = false;
    }
  }
  lastStats = inbound;
  const codec = codecs[inbound.codecId];
  if (codec) parts.push(codec.split('/')[1]);
  if (effects && picture.cost()) parts.push(`effects ${picture.cost().toFixed(1)} ms`);
  $('stats').textContent = parts.join(' · ');
  $('stats').hidden = !live;
}

// ---------- interface ----------

function bindToggle(id, after) {
  $(id).checked = Boolean(settings[id]);
  $(id).onchange = () => {
    save({ [id]: $(id).checked });
    after?.();
  };
}

function bindDelay(id, route) {
  const show = () => ($(`${id}Value`).textContent = `${$(id).value} ms`);
  $(id).value = settings[id];
  show();
  $(id).oninput = () => {
    show();
    save({ [id]: Number($(id).value) });
    setRouteDelay(route(), settings[id]);
  };
}

// Double-click a slider to put it back where it started.
function bindSlider(id, format, after) {
  const input = $(id);
  const show = () => ($(`${id}Value`).textContent = format(Number(input.value)));
  input.value = settings[id];
  show();
  input.oninput = () => {
    show();
    save({ [id]: Number(input.value) });
    after();
  };
  input.ondblclick = () => {
    input.value = input.defaultValue;
    input.oninput();
  };
}

function showCamera(state) {
  $('cameraNotice').hidden = state.state !== 'error';
  $('cameraNotice').textContent = state.detail;
  $('usage').hidden = state.state === 'error';
}

async function init() {
  if (!settings.room) save({ room: newRoom() });

  bindToggle('fill');
  bindToggle('mirror', showPicture);
  bindToggle('closeToTray');
  bindToggle('launchAtLogin');
  bindToggle('micDelayOn', buildMicDelay);
  bindDelay('phoneAudioDelay', () => phoneRoute);
  bindDelay('micDelay', () => micRoute);
  settings.rotate = Number(settings.rotate) & 3;
  settings.zoom = Math.min(4, Math.max(1, Number(settings.zoom) || 1));

  const signed = (value) => (value > 0 ? `+${value}` : String(value));
  bindSlider('sharpen', (value) => (value ? String(value) : 'Off'), showPicture);
  bindSlider('blurAmount', String, showPicture);
  for (const id of COLOR) bindSlider(id, signed, showPicture);
  bindToggle('blur', startBlur);
  $('look').value = settings.look;
  $('look').onchange = () => {
    save({ look: $('look').value });
    showPicture();
  };
  $('resetColor').onclick = (event) => {
    event.preventDefault();
    save({ look: 'none', ...Object.fromEntries(COLOR.map((key) => [key, 0])) });
    $('look').value = 'none';
    for (const id of COLOR) $(id).ondblclick();
  };
  $('zoom').oninput = onZoom;
  $('zoom').ondblclick = () => {
    $('zoom').value = $('zoom').min;
    onZoom();
  };
  api.onVisible((visible) => (windowVisible = visible));
  windowVisible = await api.visible();
  showZoom();
  startBlur();
  $('rotateLeft').onclick = () => {
    save({ rotate: (settings.rotate + 3) & 3 });
    showPicture();
  };
  $('rotateRight').onclick = () => {
    save({ rotate: (settings.rotate + 1) & 3 });
    showPicture();
  };
  $('showPairing').onclick = () => {
    pairingOpen = !pairingOpen;
    showOverlay();
  };

  $('phoneAudioOut').onchange = () => {
    save({ phoneAudioOut: $('phoneAudioOut').value });
    buildPhoneAudio();
  };
  $('micIn').onchange = () => {
    save({ micIn: $('micIn').value });
    buildMicDelay();
  };
  $('micOut').onchange = () => {
    save({ micOut: $('micOut').value });
    buildMicDelay();
  };
  $('useSuggestion').onclick = (event) => {
    event.preventDefault();
    $('micDelay').value = Math.round(suggestedDelay / 5) * 5;
    $('micDelay').oninput();
  };
  $('copy').onclick = async () => {
    await navigator.clipboard.writeText(pairingLink());
    toast('Link copied');
  };
  $('newCode').onclick = () => {
    if (!confirm('Create a new pairing code? Your phone will need to scan it again.')) return;
    save({ room: newRoom() });
    showPairing();
    connect();
  };
  $('server').value = settings.server;
  $('saveServer').onclick = () => {
    const value = $('server').value.trim();
    if (!/^https?:\/\/[^\s/]+/.test(value)) return toast('Enter a full address starting with https://');
    save({ server: value });
    showPairing();
    connect();
  };
  document.addEventListener('click', (event) => {
    const link = event.target.closest('[data-open]');
    if (!link) return;
    event.preventDefault();
    api.open(link.dataset.open);
  });

  api.onCamera(showCamera);
  showCamera(await api.camera());
  api.frames.onReaders((count) => {
    $('readers').hidden = !count;
    lastFrameAt || sendPlaceholder();
  });
  $('version').textContent = `Version ${await api.version()}`;

  await listAudioDevices();
  navigator.mediaDevices.addEventListener('devicechange', async () => {
    await listAudioDevices();
    buildMicDelay();
  });
  buildMicDelay();

  await showPairing();
  connect();
  setInterval(() => pollStats().catch(() => {}), 1000);
  setInterval(sendPlaceholder, 500);
}

init();
