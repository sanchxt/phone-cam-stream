const RESOLUTIONS = { '720p': [1280, 720], '1080p': [1920, 1080], '1440p': [2560, 1440], '4K': [3840, 2160] };
const AUTO_MBPS = { '720p': [6, 9], '1080p': [12, 18], '1440p': [20, 30], '4K': [40, 60] };
const CAMERA_RETRIES = [300, 700, 1500];
const CODEC_NAMES = { H264: 'H.264', H265: 'HEVC (H.265)', VP8: 'VP8', VP9: 'VP9', AV1: 'AV1' };
const DEFAULTS = {
  camera: 'environment',
  resolution: '1080p',
  fps: 30,
  bitrate: 0,
  codec: 'auto',
  priority: 'maintain-resolution',
  mic: false,
  voice: false,
  rotation: 'auto',
  beforeShow: '',
  callZoom: 1,
  callX: 0,
  callY: 0,
  selfX: 0,
  selfY: 1,
};

const $ = (id) => document.getElementById(id);
const store = {
  get(key, fallback) {
    try {
      const value = localStorage.getItem(key);
      return value === null ? fallback : JSON.parse(value);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  },
};

const settings = { ...DEFAULTS, ...store.get('settings', {}) };
const outgoing = new MediaStream();
let room = /^[A-Za-z0-9_-]{16,64}$/.test(location.hash.slice(1)) ? location.hash.slice(1) : null;
let iceServers = [];
let socket = null;
let socketRetry = 0;
let replaced = false;
let peerPresent = false;
let pc = null;
let session = null;
let videoSender = null;
let audioSender = null;
let videoTransceiver = null;
let videoTrack = null;
let audioTrack = null;
let pendingCandidates = [];
let negotiating = Promise.resolve();
let wakeLock = null;
let lastBytes = null;
let toastTimer = 0;
let acquiring = Promise.resolve();
let workingCamera = null;
let deviceTurns = null;
let stateTimer = 0;
let callTrack = null;
let callOn = false;
let showing = false;
let switching = 0;
let watching = true;
let quietTimer = 0;

function save() {
  store.set('settings', settings);
}

function toast(text) {
  const element = $('toast');
  element.textContent = text;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (element.hidden = true), 3500);
}

function setStatus(text, state) {
  $('status').textContent = text;
  $('dot').className = `dot ${state || ''}`;
}

function showMode() {
  $('modeResolution').textContent = settings.resolution;
  $('modeRate').textContent = `${settings.fps} fps`;
  for (const id of ['resolution', 'fps']) {
    for (const button of $(id).children) button.setAttribute('aria-pressed', String(button.dataset.value === String(settings[id])));
  }
  $('rotation').value = settings.rotation;
  $('turnLabel').textContent = { auto: 'Auto', 0: 'Off' }[settings.rotation] || `${settings.rotation}°`;
}

function openSheet(open) {
  $('sheet').hidden = $('scrim').hidden = !open;
}

// ---------- rotation ----------
// With the phone's rotation lock on, the browser keeps sending an upright-portrait picture however the phone is held.
// The tilt sensor tells us how it is really held, and the desktop app turns the picture by the difference.

function screenTurns() {
  const angle = screen.orientation?.angle ?? window.orientation ?? 0;
  return (((360 - angle) % 360) + 360) % 360 / 90;
}

function extraTurns() {
  if (settings.rotation !== 'auto') return Number(settings.rotation) / 90;
  if (deviceTurns === null) return 0;
  return (deviceTurns - screenTurns() + 4) % 4;
}

function readyToShow() {
  return showing && !switching && videoTrack?.getSettings().facingMode !== 'user';
}

// Tells the desktop app how to turn the picture, how far this camera can zoom, so it can offer the same slider, and which mic is on.
function sendState() {
  clearTimeout(stateTimer);
  const mic = { on: audioTrack?.readyState === 'live', name: audioTrack?.label || '' };
  stateTimer = setTimeout(() => session && signal({ kind: 'state', session, rotation: extraTurns() * 90, zoom: zoomRange(), mic, showing: readyToShow() }), 300);
}

function onTilt(event) {
  if (event.beta == null || event.gamma == null) return;
  const beta = (event.beta * Math.PI) / 180;
  const gamma = (event.gamma * Math.PI) / 180;
  const downX = Math.cos(beta) * Math.sin(gamma);
  const downY = -Math.sin(beta);
  if (Math.hypot(downX, downY) < 0.5) return;

  const angle = ((Math.atan2(downX, -downY) * 180) / Math.PI + 360) % 360;
  const nearest = Math.round(angle / 90) % 4;
  const offset = Math.abs(((angle - nearest * 90 + 540) % 360) - 180);
  if (offset > 30 || nearest === deviceTurns) return;
  deviceTurns = nearest;
  sendState();
}

async function watchTilt(permission) {
  const granted = await Promise.resolve(permission).catch(() => 'denied');
  if (granted !== 'granted') return;
  addEventListener('deviceorientation', onTilt);
  screen.orientation?.addEventListener?.('change', sendState);
  addEventListener('orientationchange', sendState);
}

// ---------- the call from the PC ----------
// The desktop app can send its call window back here. It sits against the edge with the front lens, so looking at the
// people is looking at the camera, and the controls clear away because they would be in between.

function calling() {
  return document.body.classList.contains('calling');
}

function showControls() {
  clearTimeout(quietTimer);
  document.body.classList.remove('quiet');
  if (calling()) quietTimer = setTimeout(() => document.body.classList.add('quiet'), 4000);
}

// Held upright the lens is above the screen. Turned sideways it is on whichever side the top of the phone went to.
function placeCall() {
  document.body.dataset.lens = { 1: 'right', 3: 'left' }[screenTurns()] || 'top';
  layoutCall();
}

// The call steps aside while the back camera is showing something, so the phone is a viewfinder then.
function showCall(on) {
  callOn = on;
  const show = Boolean(on && callTrack && !showing);
  if (show === calling()) return;
  document.body.classList.toggle('calling', show);
  $('call').srcObject = show ? new MediaStream([callTrack]) : null;
  $('callArea').hidden = $('fillButton').hidden = !show;
  $('dimButton').hidden = show;
  if (show) $('dim').hidden = true;
  placeCall();
  showControls();
  if (show && watching && videoTrack?.getSettings().facingMode === 'environment') toast('Tap Flip to use the front camera with the call.');
  else if (show && !store.get('callHint', false)) {
    toast('Pinch the call to zoom in on people, and drag to move it.');
    store.set('callHint', true);
  }
}

// Sizes and places the call. callX and callY are the share of it that is cut off on the left and at the top. It never
// leaves a gap at the lens, but can be pushed off that edge, which hides a browser's tabs and brings faces up to the lens.
function layoutCall() {
  const video = $('call');
  const { clientWidth: areaWidth, clientHeight: areaHeight } = $('callArea');
  if (!video.videoWidth || !areaWidth) return null;
  const fit = Math.min(areaWidth / video.videoWidth, areaHeight / video.videoHeight);
  const width = video.videoWidth * fit * settings.callZoom;
  const height = video.videoHeight * fit * settings.callZoom;
  const { lens } = document.body.dataset;
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const across = (offset, size, area) => (size <= area ? (area - size) / 2 : clamp(offset, area - size, 0));

  let x = -settings.callX * width;
  let y = -settings.callY * height;
  if (lens === 'left') x = clamp(x, -0.7 * width, 0);
  else if (lens === 'right') x = clamp(x, areaWidth - width, areaWidth - 0.3 * width);
  else x = across(x, width, areaWidth);
  y = lens === 'top' ? clamp(y, -0.7 * height, 0) : across(y, height, areaHeight);

  Object.assign(video.style, { width: `${width}px`, height: `${height}px`, transform: `translate(${x}px, ${y}px)` });
  $('fillButton').setAttribute('aria-pressed', String(settings.callZoom > 1.01));
  return { x, y, width, height, areaWidth, areaHeight };
}

// Zooms around a point of the call area, which stays where it is, and moves by dx, dy on top of that.
function moveCall(zoom, atX, atY, dx = 0, dy = 0) {
  const now = layoutCall();
  if (!now) return;
  const next = Math.min(6, Math.max(1, zoom));
  const ratio = next / settings.callZoom;
  settings.callZoom = next;
  settings.callX = -(atX - (atX - now.x) * ratio + dx) / (now.width * ratio);
  settings.callY = -(atY - (atY - now.y) * ratio + dy) / (now.height * ratio);
  const placed = layoutCall();
  settings.callX = -placed.x / placed.width;
  settings.callY = -placed.y / placed.height;
}

// Bigger people in one tap. Upright it stops at about a square, because filling the whole screen would drop the faces to
// its middle, far from the lens.
function toggleFill() {
  const now = layoutCall();
  if (!now) return;
  if (settings.callZoom > 1.01) Object.assign(settings, { callZoom: 1, callX: 0, callY: 0 });
  else {
    const upright = document.body.dataset.lens === 'top' && now.areaHeight > now.areaWidth;
    const height = upright ? Math.min(now.areaHeight, now.areaWidth * 1.1) : now.areaHeight;
    moveCall(Math.max(now.areaWidth / now.width, height / now.height), now.areaWidth / 2, upright ? 0 : now.areaHeight / 2);
  }
  layoutCall();
  save();
}

// One finger moves the call, two zoom it, and a tap shows or hides the controls.
function bindCallTouch() {
  const area = $('callArea');
  const fingers = new Map();
  let travelled = 0;
  let most = 0;
  const middle = () => {
    const points = [...fingers.values()];
    const box = area.getBoundingClientRect();
    const x = points.reduce((sum, point) => sum + point.x, 0) / points.length - box.left;
    const y = points.reduce((sum, point) => sum + point.y, 0) / points.length - box.top;
    return { x, y, spread: points.length > 1 ? Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y) : 0 };
  };
  area.onpointerdown = (event) => {
    if (!fingers.size) travelled = most = 0;
    if (fingers.size === 2) return;
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    most = Math.max(most, fingers.size);
    area.setPointerCapture(event.pointerId);
  };
  area.onpointermove = (event) => {
    if (!fingers.has(event.pointerId)) return;
    const before = middle();
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const after = middle();
    travelled += Math.hypot(after.x - before.x, after.y - before.y) + Math.abs(after.spread - before.spread);
    // A finger is never perfectly still, so a tap must not nudge the call.
    if (travelled < 8) return;
    const zoom = before.spread && after.spread ? settings.callZoom * (after.spread / before.spread) : settings.callZoom;
    moveCall(zoom, before.x, before.y, after.x - before.x, after.y - before.y);
  };
  area.onpointerup = area.onpointercancel = (event) => {
    if (!fingers.delete(event.pointerId) || fingers.size) return;
    if (travelled >= 8) return save();
    if (event.type !== 'pointerup' || most > 1) return;
    if (document.body.classList.contains('quiet')) return showControls();
    clearTimeout(quietTimer);
    document.body.classList.add('quiet');
  };
  // Safari's own pinch would zoom the whole page.
  document.addEventListener('gesturestart', (event) => calling() && event.preventDefault());
}

// Your own small picture can be dragged anywhere the controls are not. The place is kept as a share of that space, so it
// still fits when the phone is turned.
function placeSelf() {
  $('preview').style.setProperty('--x', settings.selfX);
  $('preview').style.setProperty('--y', settings.selfY);
}

function bindSelf() {
  const preview = $('preview');
  let last = null;
  placeSelf();
  preview.onpointerdown = (event) => {
    if (!calling()) return;
    last = event;
    preview.setPointerCapture(event.pointerId);
    showControls();
    event.preventDefault();
  };
  preview.onpointermove = (event) => {
    if (!last || event.pointerId !== last.pointerId) return;
    const box = preview.getBoundingClientRect();
    // What is left of the space once the picture itself is in it, worked out from where it sits now.
    const probe = (x, y) => {
      preview.style.setProperty('--x', x);
      preview.style.setProperty('--y', y);
      return preview.getBoundingClientRect();
    };
    const start = probe(0, 0);
    const end = probe(1, 1);
    const share = (value, from, to) => (to > from ? Math.min(1, Math.max(0, (value - from) / (to - from))) : 0);
    settings.selfX = share(box.left + event.clientX - last.clientX, start.left, end.left);
    settings.selfY = share(box.top + event.clientY - last.clientY, start.top, end.top);
    last = event;
    placeSelf();
    showControls();
  };
  preview.onpointerup = preview.onpointercancel = () => {
    if (last) save();
    last = null;
  };
}

function bindCall() {
  bindSelf();
  bindCallTouch();
  $('call').addEventListener('resize', layoutCall);
  addEventListener('resize', layoutCall);
  $('bar').addEventListener('click', showControls);
  $('fillButton').onclick = toggleFill;
  screen.orientation?.addEventListener?.('change', placeCall);
  addEventListener('orientationchange', placeCall);
}

// ---------- remote for the desktop app ----------

// The buttons only appear once the desktop app has said it understands them. Rotation then lives in the settings sheet.
function onRemote(data) {
  if (typeof data.watching === 'boolean' && data.watching !== watching) {
    watching = data.watching;
    applyEncoding();
    showConnected();
  }
  if (typeof data.cover === 'boolean') {
    $('cover').hidden = $('show').hidden = false;
    $('turn').hidden = true;
    $('cover').setAttribute('aria-pressed', String(data.cover));
    $('cover').lastElementChild.textContent = data.cover ? 'Uncover' : 'Cover';
  }
  if (typeof data.show === 'boolean') setShowing(data.show).catch(cameraLost);
  if (typeof data.call === 'boolean') showCall(data.call);
}

function command(data) {
  signal({ kind: 'command', session, ...data });
}

function showConnected() {
  if (pc?.connectionState === 'connected') setStatus(watching ? 'Live on your PC' : 'Ready. Your webcam is on', watching ? 'live' : '');
}

// Goes to the back camera to show something, and afterwards back to the one before. The desktop app waits to be told the
// switch is done (see sendState), so nobody sees the front camera without its blur.
async function setShowing(on) {
  if (on === showing) return;
  showing = on;
  $('show').setAttribute('aria-pressed', String(on));
  showCall(callOn);
  if (on) settings.beforeShow ||= settings.camera;
  const wanted = on ? 'environment' : settings.beforeShow || settings.camera;
  if (!on) settings.beforeShow = '';
  save();
  if (wanted === settings.camera) return sendState();
  switching++;
  settings.camera = wanted;
  try {
    await acquireVideo();
  } finally {
    switching--;
    sendState();
  }
}

function targetBitrate() {
  if (settings.bitrate) return settings.bitrate * 1e6;
  const [low, high] = AUTO_MBPS[settings.resolution];
  return (settings.fps > 30 ? high : low) * 1e6;
}

function videoConstraints() {
  const [width, height] = RESOLUTIONS[settings.resolution];
  const constraints = { width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: settings.fps } };
  if (settings.camera === 'environment' || settings.camera === 'user') constraints.facingMode = { exact: settings.camera };
  else constraints.deviceId = { exact: settings.camera };
  return constraints;
}

function audioConstraints() {
  return { echoCancellation: settings.voice, noiseSuppression: settings.voice, autoGainControl: settings.voice };
}

function describeTrack() {
  if (!videoTrack) return;
  const actual = videoTrack.getSettings();
  const [width, height] = RESOLUTIONS[settings.resolution];
  const long = Math.max(actual.width || 0, actual.height || 0);
  const short = Math.min(actual.width || 0, actual.height || 0);
  const rate = Math.round(actual.frameRate || 0);
  $('actual').textContent = `Camera is giving ${long}×${short} at ${rate} fps.`;
  $('preview').classList.toggle('mirrored', actual.facingMode === 'user');
  if (long < width || short < height || rate < settings.fps - 1) {
    toast(`This camera can only do ${long}×${short} at ${rate} fps here.`);
  }
}

function showCapabilities() {
  const capabilities = videoTrack?.getCapabilities?.() || {};
  const current = videoTrack?.getSettings?.() || {};
  const zoom = capabilities.zoom;
  $('zoomRow').hidden = !(zoom && zoom.max > zoom.min);
  if (zoom) {
    Object.assign($('zoom'), { min: zoom.min, max: zoom.max, step: zoom.step || 0.1, value: current.zoom || zoom.min });
  }
  $('torchRow').hidden = !capabilities.torch;
  $('torch').checked = Boolean(current.torch);
  sendState();
}

function zoomRange() {
  const slider = $('zoom');
  if ($('zoomRow').hidden) return null;
  return { min: Number(slider.min), max: Number(slider.max), step: Number(slider.step), value: Number(slider.value) };
}

function setZoom(value) {
  $('zoom').value = value;
  videoTrack?.applyConstraints({ advanced: [{ zoom: Number($('zoom').value) }] }).catch(() => {});
}

async function listCameras() {
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'videoinput');
  const select = $('camera');
  select.replaceChildren(new Option('Back camera', 'environment'), new Option('Front camera', 'user'));
  for (const device of devices) {
    if (device.deviceId && device.label) select.add(new Option(device.label, device.deviceId));
  }
  select.value = [...select.options].some((option) => option.value === settings.camera) ? settings.camera : 'environment';
}

function listCodecs() {
  const select = $('codec');
  const codecs = RTCRtpSender.getCapabilities?.('video')?.codecs || [];
  const names = [...new Set(codecs.map((codec) => codec.mimeType.split('/')[1].toUpperCase()))].filter((name) => CODEC_NAMES[name]);
  select.replaceChildren(new Option('Auto', 'auto'), ...names.map((name) => new Option(CODEC_NAMES[name], name)));
  select.value = names.includes(settings.codec) ? settings.codec : 'auto';
  settings.codec = select.value;
}

// Firefox on Android can need a second or two to let go of one camera before the next one opens, and fails until then.
async function openCamera() {
  const video = videoConstraints();
  const delays = [...CAMERA_RETRIES];
  for (;;) {
    try {
      return await navigator.mediaDevices.getUserMedia({ video });
    } catch (error) {
      if (error.name === 'OverconstrainedError' && video.facingMode?.exact) {
        video.facingMode = { ideal: settings.camera };
        continue;
      }
      if (!['AbortError', 'NotReadableError'].includes(error.name) || !delays.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, delays.shift()));
    }
  }
}

function acquireVideo() {
  acquiring = acquiring.catch(() => {}).then(async () => {
    if (videoTrack) {
      outgoing.removeTrack(videoTrack);
      videoTrack.stop();
    }
    const wanted = settings.camera;
    let stream;
    let problem = '';
    try {
      stream = await openCamera();
    } catch (error) {
      const fallback = workingCamera || 'environment';
      if (wanted === fallback) throw error;
      settings.camera = fallback;
      stream = await openCamera();
      problem = error.name === 'NotAllowedError' ? 'Access to that camera was blocked.' : `That camera could not be opened (${error.name}).`;
    }
    videoTrack = stream.getVideoTracks()[0];
    const facing = videoTrack.getSettings().facingMode;
    if (['environment', 'user'].includes(settings.camera) && ['environment', 'user'].includes(facing) && facing !== settings.camera) {
      settings.camera = facing;
      problem ||= `This browser offers no ${wanted === 'user' ? 'front' : 'back'} camera.`;
    }
    workingCamera = settings.camera;
    save();
    $('camera').value = settings.camera;
    videoTrack.contentHint = settings.priority === 'maintain-framerate' ? 'motion' : 'detail';
    videoTrack.addEventListener('ended', () => document.visibilityState === 'visible' && recover());
    outgoing.addTrack(videoTrack);
    $('preview').srcObject = new MediaStream([videoTrack]);
    if (videoSender) await videoSender.replaceTrack(videoTrack);
    describeTrack();
    showCapabilities();
    if (problem) toast(problem);
  });
  return acquiring;
}

function cameraLost() {
  toast('The camera stopped responding. Reload the page, or restart the browser.');
}

async function changeVideoMode() {
  if (!videoTrack || videoTrack.readyState !== 'live') return acquireVideo();
  const [width, height] = RESOLUTIONS[settings.resolution];
  try {
    await videoTrack.applyConstraints({ width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: settings.fps } });
    const actual = videoTrack.getSettings();
    const reached = Math.max(actual.width, actual.height) === width && Math.round(actual.frameRate) >= settings.fps - 1;
    if (!reached) return acquireVideo();
    describeTrack();
  } catch {
    return acquireVideo();
  }
}

function showMic() {
  $('mic').setAttribute('aria-pressed', String(settings.mic));
  $('micLabel').textContent = settings.mic ? 'Mic on' : 'Mic off';
}

async function setMic(enabled) {
  settings.mic = enabled;
  save();
  showMic();
  if (audioTrack) {
    outgoing.removeTrack(audioTrack);
    audioTrack.stop();
    audioTrack = null;
  }
  if (enabled) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints() });
      audioTrack = stream.getAudioTracks()[0];
      outgoing.addTrack(audioTrack);
    } catch {
      settings.mic = false;
      save();
      showMic();
      toast('Microphone access was blocked.');
    }
  }
  if (audioSender) await audioSender.replaceTrack(audioTrack);
  sendState();
}

async function applyEncoding() {
  if (!videoSender) return;
  const parameters = videoSender.getParameters();
  if (!parameters.encodings?.length) parameters.encodings = [{}];
  // While the PC uses its own webcam, sending would only warm the phone.
  parameters.encodings[0].active = watching;
  parameters.encodings[0].maxBitrate = targetBitrate();
  parameters.encodings[0].maxFramerate = settings.fps;
  parameters.degradationPreference = settings.priority;
  try {
    await videoSender.setParameters(parameters);
  } catch {
    delete parameters.degradationPreference;
    await videoSender.setParameters(parameters).catch(() => {});
  }
  if (videoTrack) videoTrack.contentHint = settings.priority === 'maintain-framerate' ? 'motion' : 'detail';
}

function applyCodec() {
  if (!videoTransceiver?.setCodecPreferences) return;
  const codecs = RTCRtpSender.getCapabilities('video').codecs;
  if (settings.codec === 'auto') return videoTransceiver.setCodecPreferences(codecs);
  const wanted = `video/${settings.codec}`.toLowerCase();
  const first = codecs.filter((codec) => codec.mimeType.toLowerCase() === wanted);
  const rest = codecs.filter((codec) => codec.mimeType.toLowerCase() !== wanted);
  videoTransceiver.setCodecPreferences([...first, ...rest]);
}

function signal(data) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'signal', data }));
}

function negotiate() {
  negotiating = negotiating
    .catch(() => {})
    .then(async () => {
      if (!pc) return;
      const active = pc;
      await active.setLocalDescription(await active.createOffer());
      if (pc === active) signal({ kind: 'offer', session, sdp: active.localDescription.sdp });
    });
  return negotiating;
}

function closePeer() {
  if (!pc) return;
  showCall(false);
  callTrack = null;
  watching = true;
  pc.onconnectionstatechange = null;
  pc.onicecandidate = null;
  pc.close();
  pc = null;
  videoSender = audioSender = videoTransceiver = null;
  pendingCandidates = [];
  lastBytes = null;
  $('stats').hidden = true;
}

function startPeer() {
  closePeer();
  if (!peerPresent || !videoTrack) return;

  session = crypto.randomUUID();
  pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  videoTransceiver = pc.addTransceiver(videoTrack, {
    direction: 'sendonly',
    streams: [outgoing],
    sendEncodings: [{ maxBitrate: targetBitrate(), maxFramerate: settings.fps }],
  });
  videoSender = videoTransceiver.sender;
  audioSender = pc.addTransceiver('audio', { direction: 'sendonly', streams: [outgoing] }).sender;
  if (audioTrack) audioSender.replaceTrack(audioTrack);
  // Room for the call window, whether or not the desktop app sends one. Must stay the second video slot.
  const callReceiver = pc.addTransceiver('video', { direction: 'recvonly' }).receiver;
  callTrack = callReceiver.track;
  try {
    callReceiver.jitterBufferTarget = 0;
  } catch {}
  try {
    applyCodec();
  } catch {}

  const active = pc;
  pc.onicecandidate = (event) => event.candidate && signal({ kind: 'candidate', session, candidate: event.candidate.toJSON() });
  pc.onconnectionstatechange = () => {
    if (pc !== active) return;
    const state = pc.connectionState;
    if (state === 'connected') {
      showConnected();
      applyEncoding();
    } else if (state === 'connecting') {
      setStatus('Connecting', '');
    } else if (state === 'failed' || state === 'disconnected') {
      setStatus('Reconnecting', 'bad');
      setTimeout(() => pc === active && pc.connectionState !== 'connected' && startPeer(), state === 'failed' ? 500 : 4000);
    }
  };

  setStatus('Connecting', '');
  negotiate();
}

async function onSignal(data) {
  if (!pc || data.session !== session) return;
  if (data.kind === 'answer') {
    await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
    for (const candidate of pendingCandidates.splice(0)) await pc.addIceCandidate(candidate).catch(() => {});
    applyEncoding();
    sendState();
  } else if (data.kind === 'candidate') {
    if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
    else pendingCandidates.push(data.candidate);
  } else if (data.kind === 'control') {
    onRemote(data);
    if (Number.isFinite(data.zoom) && !$('zoomRow').hidden) setZoom(data.zoom);
  }
}

function setPeerPresent(present) {
  peerPresent = present;
  if (present) startPeer();
  else {
    closePeer();
    setStatus('Waiting for the desktop app', '');
  }
}

function connectSocket() {
  if (replaced) return;
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${scheme}://${location.host}/ws`);
  const active = socket;
  socket.onopen = () => {
    socketRetry = 0;
    socket.send(JSON.stringify({ type: 'join', room, role: 'phone' }));
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.type === 'joined') setPeerPresent(message.peer);
    else if (message.type === 'peer') setPeerPresent(message.present);
    else if (message.type === 'signal') onSignal(message.data).catch(() => {});
  };
  socket.onclose = (event) => {
    if (socket !== active) return;
    if (event.code === 4001) {
      replaced = true;
      closePeer();
      setStatus('Opened in another tab', 'bad');
      return;
    }
    if (pc?.connectionState !== 'connected') setStatus('Reconnecting', 'bad');
    socketRetry = Math.min(socketRetry + 1, 5);
    setTimeout(connectSocket, socketRetry * 1000);
  };
}

async function keepAwake() {
  try {
    if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock?.request('screen');
  } catch {}
}

async function recover() {
  await keepAwake();
  await new Promise((resolve) => setTimeout(resolve, 600));
  if (!videoTrack || videoTrack.readyState === 'ended' || videoTrack.muted) {
    await acquireVideo().catch(cameraLost);
  }
  if (settings.mic && (!audioTrack || audioTrack.readyState === 'ended')) await setMic(true);
  if (socket?.readyState > WebSocket.OPEN && !replaced) connectSocket();
}

async function pollStats() {
  if (!pc || pc.connectionState !== 'connected' || !videoSender) return;
  const report = await videoSender.getStats();
  let outbound = null;
  let rtt = null;
  const codecs = {};
  report.forEach((entry) => {
    if (entry.type === 'outbound-rtp' && entry.kind === 'video') outbound = entry;
    else if (entry.type === 'codec') codecs[entry.id] = entry.mimeType;
    else if (entry.type === 'candidate-pair' && entry.nominated && entry.currentRoundTripTime != null) rtt = entry.currentRoundTripTime;
  });
  if (!outbound) return;

  const parts = [];
  if (outbound.frameWidth) parts.push(`${outbound.frameWidth}×${outbound.frameHeight}`);
  if (outbound.framesPerSecond != null) parts.push(`${Math.round(outbound.framesPerSecond)} fps`);
  if (lastBytes) {
    const seconds = (outbound.timestamp - lastBytes.timestamp) / 1000;
    if (seconds > 0) parts.push(`${(((outbound.bytesSent - lastBytes.bytes) * 8) / seconds / 1e6).toFixed(1)} Mbps`);
  }
  lastBytes = { bytes: outbound.bytesSent, timestamp: outbound.timestamp };
  const codec = codecs[outbound.codecId];
  if (codec) parts.push(codec.split('/')[1]);
  if (rtt != null) parts.push(`${Math.round(rtt * 1000)} ms`);
  if (outbound.qualityLimitationReason && outbound.qualityLimitationReason !== 'none') {
    parts.push(`limited by ${outbound.qualityLimitationReason}`);
  }
  $('stats').textContent = parts.join(' · ');
  $('stats').hidden = false;
}

// iPhones offer no full screen for web pages, so the button stays hidden there.
function bindFullScreen() {
  const root = document.documentElement;
  const enter = root.requestFullscreen || root.webkitRequestFullscreen;
  const leave = document.exitFullscreen || document.webkitExitFullscreen;
  if (!enter || !(document.fullscreenEnabled ?? document.webkitFullscreenEnabled)) return;

  const isFull = () => Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  const show = () => {
    $('full').setAttribute('aria-pressed', String(isFull()));
    $('full').setAttribute('aria-label', isFull() ? 'Leave full screen' : 'Full screen');
  };
  $('full').hidden = false;
  $('full').onclick = async () => {
    try {
      await (isFull() ? leave.call(document) : enter.call(root, { navigationUI: 'hide' }));
    } catch {
      toast('This browser did not allow full screen.');
    }
  };
  for (const name of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(name, show);
  show();
}

function bindControls() {
  for (const key of ['bitrate', 'priority']) $(key).value = String(settings[key]);
  $('voice').checked = settings.voice;
  showMode();

  $('camera').onchange = async (event) => {
    settings.camera = event.target.value;
    save();
    await acquireVideo().catch(cameraLost);
  };
  $('flip').onclick = async () => {
    // Leaving the back camera is the same as being done showing.
    if (showing) return command({ show: false });
    const facing = videoTrack?.getSettings().facingMode || settings.camera;
    settings.camera = facing === 'user' ? 'environment' : 'user';
    $('flip').disabled = true;
    await acquireVideo().catch(cameraLost);
    $('flip').disabled = false;
  };
  $('resolution').onclick = async (event) => {
    const value = event.target.dataset.value;
    if (!value || value === settings.resolution) return;
    settings.resolution = value;
    save();
    showMode();
    await changeVideoMode();
    applyEncoding();
  };
  $('fps').onclick = async (event) => {
    const value = Number(event.target.dataset.value);
    if (!value || value === settings.fps) return;
    settings.fps = value;
    save();
    showMode();
    await changeVideoMode();
    applyEncoding();
  };
  $('rotation').onchange = (event) => {
    settings.rotation = event.target.value;
    save();
    showMode();
    sendState();
  };
  $('turn').onclick = () => {
    const order = ['auto', '90', '180', '270'];
    settings.rotation = order[(order.indexOf(settings.rotation) + 1) % order.length];
    save();
    showMode();
    sendState();
  };
  $('bitrate').onchange = (event) => {
    settings.bitrate = Number(event.target.value);
    save();
    applyEncoding();
  };
  $('priority').onchange = (event) => {
    settings.priority = event.target.value;
    save();
    applyEncoding();
  };
  $('codec').onchange = (event) => {
    settings.codec = event.target.value;
    save();
    try {
      applyCodec();
      negotiate();
    } catch {
      toast('That codec is not available.');
    }
  };
  $('zoom').oninput = (event) => {
    setZoom(event.target.value);
    sendState();
  };
  $('torch').onchange = (event) => videoTrack?.applyConstraints({ advanced: [{ torch: event.target.checked }] }).catch(() => {});
  $('voice').onchange = (event) => {
    settings.voice = event.target.checked;
    save();
    if (settings.mic) setMic(true);
  };
  $('show').onclick = () => command({ show: !showing });
  $('cover').onclick = () => command({ cover: $('cover').getAttribute('aria-pressed') !== 'true' });
  bindFullScreen();
  bindCall();
  $('mic').onclick = async () => {
    await setMic(!settings.mic);
    if (settings.mic) toast('Mic is on. The Sound tab on your PC shows what to choose.');
  };
  $('openSettings').onclick = () => openSheet(true);
  $('closeSettings').onclick = $('scrim').onclick = () => openSheet(false);
  $('dimButton').onclick = () => ($('dim').hidden = false);
  $('dim').ondblclick = () => ($('dim').hidden = true);

  let lastTap = 0;
  $('dim').addEventListener('touchend', (event) => {
    event.preventDefault();
    if (event.timeStamp - lastTap < 400) $('dim').hidden = true;
    lastTap = event.timeStamp;
  });
}

async function begin() {
  // The page was closed while showing something.
  if (settings.beforeShow) {
    settings.camera = settings.beforeShow;
    settings.beforeShow = '';
  }
  const tiltPermission = window.DeviceOrientationEvent?.requestPermission ? DeviceOrientationEvent.requestPermission() : 'granted';
  $('startError').hidden = true;
  if (!navigator.mediaDevices?.getUserMedia) {
    $('startError').textContent = 'This browser cannot use the camera. On iPhone, open this page in Safari.';
    $('startError').hidden = false;
    return;
  }
  try {
    await acquireVideo();
  } catch (error) {
    $('startError').textContent =
      error.name === 'NotAllowedError'
        ? 'Camera access was blocked. Allow it in your browser settings and try again.'
        : `The camera could not be started (${error.name}).`;
    $('startError').hidden = false;
    return;
  }

  $('start').hidden = true;
  $('live').hidden = false;
  setStatus('Waiting for the desktop app', '');
  store.set('room', room);
  bindControls();
  watchTilt(tiltPermission);
  listCodecs();
  await listCameras().catch(() => {});
  if (settings.mic) await setMic(true);
  await keepAwake();
  iceServers = await fetch('config.json')
    .then((response) => response.json())
    .then((config) => config.iceServers)
    .catch(() => []);
  connectSocket();
  setInterval(() => pollStats().catch(() => {}), 1000);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && recover());
  navigator.mediaDevices.addEventListener?.('devicechange', () => listCameras().catch(() => {}));
}

function init() {
  const remembered = store.get('room', null);
  if (!room) {
    $('landing').hidden = false;
    if (remembered) {
      $('resume').hidden = false;
      $('download').classList.remove('primary');
      $('resume').onclick = () => {
        location.hash = remembered;
        location.reload();
      };
    }
    return;
  }
  $('start').hidden = false;
  $('begin').onclick = begin;
}

init();
