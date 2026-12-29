import { answerOffer, newRoom, openLink } from './link.js';
import { BACKDROPS, STYLES, createPicture } from './picture.js';
import { createRecorder, photograph } from './recorder.js';

const api = window.api;
const settings = api.settings();
const $ = (id) => document.getElementById(id);
const picture = createPicture($('processed'), () => finderFailed());
const recorder = createRecorder(api.recording);

const FORMAT_NV12 = 0;
const FORMAT_I420 = 1;
const CALL_MBPS = 5;
const OWN_CAMERA = /^phone cam stream/i;
const WIDE = 16 / 9;
// How long others keep seeing the last picture when the video stalls, before a card explains the gap.
const HOLD_MS = 15000;
const CABLE_PATTERN = /cable in(put)?\b|voicemeeter/i;
const PRESET_KEYS = [
  ...['source', 'fill', 'upright', 'secondLayout', 'mirror', 'rotate', 'zoom', 'panX', 'panY', 'autoFrame', 'sharpen', 'background', 'blurAmount', 'look'],
  ...['backdropColors', 'backdropMotion', 'backdropSize', 'backdropGrain', 'brightness', 'contrast', 'saturation', 'warmth', 'tint'],
];
const NO_VIDEO =
  'Your phone was found, but its video cannot get through. Put the phone and this PC on the same Wi-Fi, not a guest network, and turn off any VPN on both.';
const COLOR = ['brightness', 'contrast', 'saturation', 'warmth', 'tint'];
// Starting points for a backdrop's colors, each running from its ground color to its accent.
const PALETTES = {
  Ink: ['#0e0f12', '#1c1f25', '#3b414d'],
  Graphite: ['#1b1b1d', '#303033', '#8b8b90'],
  Paper: ['#f3f0ea', '#e2dcd0', '#b9b0a0'],
  Sand: ['#ead9c4', '#d2b48c', '#9c7b54'],
  Clay: ['#f1ddd0', '#dd9a78', '#a4553a'],
  Sage: ['#dfe6dc', '#a8bba3', '#5f7a66'],
  Mist: ['#e3eaef', '#aebfcb', '#5f7889'],
  Forest: ['#0f1f1a', '#1f4035', '#9fc5a8'],
  Night: ['#0b1a2b', '#17395a', '#6fa8d6'],
  Dusk: ['#1a1b3a', '#50407a', '#e9a58b'],
};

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
let phoneTrack = null;
let phoneRoute = null;
let micRoute = null;
let phoneMic = null;
let phoneHeard = false;
let phoneMicSince = 0;
let speakers = [];
let microphones = [];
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
let finderReady = false;
let windowVisible = true;
let sourceShape = 0;
let call = null;
let callTransceiver = null;
let phoneVideo = null;
let phoneShowing = false;
let showing = false;
let covered = false;
// The webcams in use: as the main camera, and as the second one.
const cams = {
  first: { open: null, opening: null, triedAt: 0, note: 'sourceNote' },
  second: { open: null, opening: null, triedAt: 0, note: 'secondNote' },
};
// The second camera's connection, when it is a phone. A guest's has once set.
let link = null;
let linkRoute = null;
let phoneCamera = true;
let photoWanted = false;
let stuckAt = '';
let stuckTimer = 0;
let tag = { key: '', canvas: null };
let liveTrack = null;
let lastSentAt = 0;
let readers = 0;
let phoneStatus = ['Starting', ''];
const insetView = Object.assign(document.createElement('video'), { muted: true, autoplay: true, playsInline: true });
const cards = {};
// Called after a preset changes the settings behind the controls' backs.
const refreshers = [];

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
  phoneStatus = [text, state];
  showStatus();
}

// With a webcam as the camera, the phone's connection is only a side note.
function showStatus() {
  const known = phoneStatus[1] === 'live' && !phoneCamera ? ['Phone microphone only', 'live'] : phoneStatus;
  const [text, state] = settings.source === 'phone' || phoneActive() ? known : cams.first.open ? ['Live from your webcam', 'live'] : ['Waiting for your webcam', ''];
  $('status').textContent = text;
  $('dot').className = `dot ${state || ''}`;
}

// Says what is probably wrong once a step has taken too long. Retrying a step does not start its clock again.
function waitingFor(step) {
  if (step === stuckAt) return;
  stuckAt = step;
  clearTimeout(stuckTimer);
  $('connectNotice').hidden = true;
  if (!step || (step === 'server' && settings.source !== 'phone')) return;
  stuckTimer = setTimeout(() => {
    $('connectNotice').textContent =
      step === 'server'
        ? 'The pairing server cannot be reached. Check your internet connection, and that a firewall or VPN is not blocking this app.'
        : NO_VIDEO;
    $('connectNotice').hidden = false;
  }, 10000);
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

// Whether the main phone's back camera is showing something.
function deskView() {
  return showing && phoneShowing && Boolean(phoneVideo);
}

function firstTrack() {
  return settings.source === 'phone' ? (phoneCamera ? phoneVideo : null) : cams.first.open?.track || null;
}

function secondTrack() {
  return link ? link.video : cams.second.open?.track || null;
}

// Whether the second camera has the main place.
function secondMain() {
  return !deskView() && Boolean(secondTrack()) && (settings.secondLayout === 'solo' || settings.secondSwapped);
}

// The camera that is added to the main one, in the corner or alongside.
function insetTrack() {
  if (deskView()) return settings.showCorner ? (settings.source === 'phone' ? secondTrack() : firstTrack()) : null;
  if (settings.secondLayout === 'solo' || !secondTrack()) return null;
  return secondMain() ? firstTrack() : secondTrack();
}

// Side by side, each camera gets half of the longer way.
function beside() {
  if (deskView() || settings.secondLayout !== 'beside' || !insetTrack()) return '';
  return settings.upright ? 'below' : 'right';
}

// Whether the picture comes from the main phone right now.
function phoneActive() {
  return deskView() || (settings.source === 'phone' && !secondMain());
}

// Another phone's picture is shown as it is: the effects are set up for the main camera.
function plainView() {
  return deskView() || (secondMain() && Boolean(link));
}

function firstTurns() {
  return ((settings.source === 'phone' ? phoneTurns : 0) + settings.rotate) & 3;
}

function secondTurns() {
  return ((link?.turns || 0) + settings.secondRotate) & 3;
}

function turns() {
  if (deskView()) return (phoneTurns + settings.deskRotate + (settings.source === 'phone' ? settings.rotate : 0)) & 3;
  return secondMain() ? secondTurns() : firstTurns();
}

function mirrored() {
  return settings.mirror && !plainView();
}

function following() {
  return settings.autoFrame && finderReady && !plainView();
}

function lensZoom() {
  return phoneActive() ? phoneZoom : null;
}

// An upright picture is cropped to its own shape here, so the virtual camera must not crop it to a wide one again.
function frameFlags() {
  return (mirrored() ? 1 : 0) | (settings.fill && !settings.upright ? 2 : 0) | (turns() << 2);
}

// Filling the frame crops the picture here rather than in the virtual camera, so the crop can be moved.
function cropBase() {
  const side = beside();
  if ((!settings.fill && !side) || !sourceShape) return [1, 1];
  const frame = settings.upright ? 1 / WIDE : WIDE;
  const seen = side === 'right' ? frame / 2 : side === 'below' ? frame * 2 : frame;
  const wanted = turns() % 2 ? 1 / seen : seen;
  if (Math.abs(sourceShape / wanted - 1) < 0.01) return [1, 1];
  return sourceShape > wanted ? [wanted / sourceShape, 1] : [1, sourceShape / wanted];
}

function visibleShare() {
  const zoom = lensZoom() || plainView() ? 1 : settings.zoom;
  return cropBase().map((share) => share / zoom);
}

// The finished picture's width over its height, as it is seen.
function frameShape() {
  const base = cropBase();
  const shape = (sourceShape * base[0]) / base[1];
  const side = beside();
  return (turns() % 2 ? 1 / shape : shape) * (side === 'right' ? 2 : side === 'below' ? 0.5 : 1);
}

// The name tag as a see-through picture of the whole frame, drawn again only when it changes.
function nameTag() {
  const [name, title] = [settings.tagName.trim(), settings.tagTitle.trim()];
  if (!settings.tagOn || !name || !sourceShape || deskView() || secondMain()) return null;
  const shape = frameShape();
  const key = [name, title, shape.toFixed(2), beside()].join('\n');
  if (key === tag.key) return tag.canvas;
  const canvas = shape >= 1 ? new OffscreenCanvas(1920, Math.round(1920 / shape)) : new OffscreenCanvas(1080, Math.round(1080 / shape));
  const context = canvas.getContext('2d');
  const unit = Math.min(canvas.width, canvas.height) / 100;
  // Side by side, the name stays in this camera's half.
  const width = beside() === 'right' ? canvas.width / 2 : canvas.width;
  const bottom = beside() === 'below' ? canvas.height / 2 : canvas.height;
  const fonts = [`600 ${4.2 * unit}px "Segoe UI Variable Display", "Segoe UI", sans-serif`, `${2.9 * unit}px "Segoe UI Variable Text", "Segoe UI", sans-serif`];
  const most = width - 14 * unit;
  context.font = fonts[0];
  const first = Math.min(most, context.measureText(name).width);
  context.font = fonts[1];
  const second = title ? Math.min(most, context.measureText(title).width) : 0;
  const high = (title ? 11.6 : 7.8) * unit;
  const top = bottom - high - 4 * unit;
  context.fillStyle = 'rgba(20, 19, 18, 0.78)';
  context.beginPath();
  context.roundRect(4 * unit, top, Math.max(first, second) + 5 * unit, high, 1.4 * unit);
  context.fill();
  context.font = fonts[0];
  context.fillStyle = '#ecebe7';
  context.fillText(name, 6.5 * unit, top + 5.4 * unit, most);
  context.font = fonts[1];
  context.fillStyle = '#b8b5af';
  context.fillText(title, 6.5 * unit, top + 9.5 * unit, most);
  tag = { key, canvas };
  return canvas;
}

// How far the cropped view can sit from the middle, as a share of the picture. Nothing until something is cropped.
function panReach() {
  return following() ? [0, 0] : visibleShare().map((share) => 0.5 - share / 2);
}

function pictureOptions() {
  const reach = panReach();
  const added = insetTrack();
  const place = {
    ...{ base: cropBase(), pan: [settings.panX * reach[0], settings.panY * reach[1]], turns: turns(), mirror: mirrored(), tag: nameTag() },
    inset: added && { video: insetView, turns: added === secondTrack() ? secondTurns() : firstTurns(), beside: beside() },
  };
  // Things held up to the camera are shown as they are, or made easy to read. A guest is a person, not a page.
  if (plainView()) {
    const page = !(secondMain() && link.once);
    return {
      ...place,
      zoom: 1,
      keystone: page ? (settings.straighten / 100) * 1.5 : 0,
      style: page ? settings.deskStyle : '',
      ...{ sharpen: page ? settings.sharpen / 100 : 0, blur: 0, backdrop: null, look: 'none' },
      ...{ brightness: 0, contrast: 0, saturation: 0, warmth: 0, tint: 0 },
    };
  }
  return {
    ...place,
    zoom: lensZoom() ? 1 : settings.zoom,
    follow: following(),
    sharpen: settings.sharpen / 100,
    blur: finderReady && settings.background === 'blur' ? settings.blurAmount / 100 : 0,
    backdrop:
      finderReady && BACKDROPS[settings.background]
        ? {
            style: settings.background,
            colors: settings.backdropColors,
            motion: settings.backdropMotion / 100,
            size: 2 ** ((settings.backdropSize - 50) / 50),
            grain: settings.backdropGrain / 100,
          }
        : null,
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
  const graded = settings.look !== 'none' || COLOR.some((key) => settings[key] !== 0);
  const placed = options.follow || options.keystone > 0 || options.style || options.tag || options.inset || options.base.some((share) => share < 1);
  effects = !effectsBroken && (placed || options.zoom > 1 || options.sharpen > 0 || options.blur > 0 || options.backdrop || (graded && !plainView()));
  $('preview').hidden = effects;
  $('processed').hidden = !effects;
  $('resetColor').hidden = !graded;
  for (const element of [$('preview'), $('processed')]) {
    element.classList.toggle('sideways', turns() % 2 === 1);
    element.style.transform = `translate(-50%, -50%) scaleX(${mirrored() ? -1 : 1}) rotate(${turns() * 90}deg)`;
  }
  $('rotateValue').textContent = `${settings.rotate * 90}°`;
  $('processed').classList.toggle('movable', panReach().some((reach) => reach > 0.001));
  showShape();
}

// The preview takes the shape of what is sent, which filling the frame changes.
function showShape() {
  if (!sourceShape) return;
  const shape = frameShape();
  $('viewer').style.setProperty('--ratio', !effects ? sourceShape : turns() % 2 ? 1 / shape : shape);
}

// A crop or digital zoom shows part of the picture, and dragging the preview chooses which part.
function bindPan() {
  const canvas = $('processed');
  let last = null;
  canvas.onpointerdown = (event) => {
    if (event.button !== 0 || !canvas.classList.contains('movable')) return;
    last = event;
    canvas.classList.add('moving');
    event.preventDefault();
  };
  window.addEventListener('pointermove', (event) => {
    if (!last) return;
    // The preview is mirrored and turned on screen, so the drag is taken back to the picture's own directions.
    const across = (event.clientX - last.clientX) * (mirrored() ? -1 : 1);
    const down = event.clientY - last.clientY;
    const angle = (turns() * Math.PI) / 2;
    const x = across * Math.cos(angle) + down * Math.sin(angle);
    const y = down * Math.cos(angle) - across * Math.sin(angle);
    last = event;
    // The picture follows the pointer, so the view moves the other way. The preview shows only the visible share.
    const reach = panReach();
    const visible = visibleShare();
    const share = (pixels, size, axis) => (reach[axis] > 0.001 ? (pixels / size) * (visible[axis] / reach[axis]) : 0);
    const clamp = (value) => Math.min(1, Math.max(-1, value));
    save({ panX: clamp(settings.panX - share(x, canvas.offsetWidth, 0)), panY: clamp(settings.panY - share(y, canvas.offsetHeight, 1)) });
  });
  const stop = () => {
    last = null;
    canvas.classList.remove('moving');
  };
  window.addEventListener('pointerup', stop);
  window.addEventListener('pointercancel', stop);
  canvas.ondblclick = () => save({ panX: 0, panY: 0 });
}

function showZoom() {
  const slider = $('zoom');
  const lens = lensZoom();
  const range = lens || { min: 1, max: 4, step: 0.05, value: settings.zoom };
  slider.disabled = !lens && (following() || plainView());
  Object.assign(slider, { min: range.min, max: range.max, step: range.step, value: range.value });
  // Some cameras count zoom from 100 rather than 1.
  const times = range.min >= 10 ? range.value / range.min : range.value;
  $('zoomValue').textContent = `${times.toFixed(1)}×`;
  const movable = panReach().some((reach) => reach > 0.001);
  $('zoomHint').textContent = slider.disabled ? 'Automatic' : movable ? 'Drag picture to move' : lens ? 'Phone camera' : 'Digital crop';
}

function onZoom() {
  const value = Number($('zoom').value);
  if (lensZoom()) {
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

async function showBackground() {
  const backdrop = BACKDROPS[settings.background];
  $('blurAmountRow').hidden = settings.background !== 'blur';
  $('backdropRows').hidden = !backdrop;
  $('imageRow').hidden = settings.background !== 'image';
  $('paletteRow').hidden = $('colorsRow').hidden = !backdrop?.colors;
  $('backdropMotionRow').hidden = $('backdropSizeRow').hidden = Boolean(backdrop?.still);
  settings.backdropColors.forEach((color, index) => {
    $(`color${index}`).value = color;
    $(`color${index}`).hidden = !backdrop || index >= backdrop.colors;
  });
  $('palette').value = Object.keys(PALETTES).find((name) => PALETTES[name].join() === settings.backdropColors.join()) || '';
  showPicture();

  if ((settings.background === 'none' && !settings.autoFrame) || finderReady) return;
  try {
    await picture.loadFinder(api.finderFiles);
    finderReady = true;
  } catch (error) {
    console.error(error);
    finderFailed();
  }
  showZoom();
  showPicture();
}

function finderFailed() {
  finderReady = false;
  $('effectsWarning').textContent = 'Backgrounds and Follow me do not work on this PC.';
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
  const soundOnly = !phoneCamera && pc?.connectionState === 'connected';
  const needed = settings.source === 'phone' && !live && !soundOnly && !secondMain();
  $('empty').hidden = !needed && !pairingOpen;
  $('showPairing').textContent = pairingOpen ? 'Hide QR code' : 'Show QR code';
  $('showPairing').disabled = needed;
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

// A picture with a short message, for when there is nothing else to send.
function card(title, detail) {
  const known = cards[title + detail];
  if (known) return known;
  const width = 1280;
  const height = 720;
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#141312';
  context.fillRect(0, 0, width, height);
  context.textAlign = 'center';
  context.fillStyle = '#ecebe7';
  context.font = '600 48px "Segoe UI Variable Display", "Segoe UI", sans-serif';
  context.fillText(title, width / 2, detail ? 346 : 376);
  context.fillStyle = '#a19e98';
  context.font = '28px "Segoe UI Variable Text", "Segoe UI", sans-serif';
  context.fillText(detail, width / 2, 400);
  const bytes = new Uint8Array(frameBytes(width, height));
  rgbaToNV12(context.getImageData(0, 0, width, height).data, width, height, bytes);
  return (cards[title + detail] = { width, height, bytes });
}

function sendPlaceholder() {
  if (!covered) {
    const now = performance.now();
    if (now - lastFrameAt < 1500) return true;
    // The virtual camera repeats its last picture by itself, so a short dropout looks like a pause.
    if (lastSentAt && now - lastSentAt < HOLD_MS) return true;
  }
  if (!api.frames.wanted()) return false;
  const waiting = settings.source !== 'phone' ? 'Waiting for the camera' : phoneCamera ? 'Waiting for the phone to connect' : 'The phone is sending sound only';
  const { width, height, bytes } = covered ? card('Be right back', '') : card('Phone Cam Stream', waiting);
  api.frames.send({ flags: 0, format: FORMAT_NV12, width, height }, bytes);
  return true;
}

// Swaps the picture for a card until it is called again. The preview here keeps running, dimmed.
function setCover(on) {
  covered = on;
  lastSentAt = 0;
  // A frame may still be on its way out, so keep trying for a moment rather than wait for the next regular turn.
  if (on) for (const delay of [0, 20, 50, 100, 200]) setTimeout(() => covered && sendPlaceholder(), delay);
  if (on) recorder.cover();
  api.covered(on);
  sendRemote();
  showActions();
}

// Hands the picture to the phone's back camera, or takes it back.
function setShow(on) {
  if (on && !remoteReady()) {
    toast(pc?.connectionState === 'connected' ? 'Reload the page on your phone first.' : 'Connect your phone first.');
    return;
  }
  showing = on;
  phoneShowing = false;
  sendRemote();
  applySource();
}

// Phone pages from before these controls existed don't leave room for the call window either.
function remoteReady() {
  return pc?.connectionState === 'connected' && Boolean(callTransceiver);
}

// Nobody sees the picture: no app has the camera open, nothing is recorded and this window is out of sight.
function idle() {
  return !readers && !windowVisible && !recorder.active();
}

// Tells the phones what is going on here. They rest while idle, and a second phone also learns whether others see it.
function sendRemote() {
  link?.tell();
  if (!session) return;
  const watching = settings.source === 'phone' || showing;
  signal({ kind: 'control', session, call: Boolean(call), cover: covered, show: showing, watching, idle: idle() });
}

function secondOnAir() {
  const track = secondTrack();
  return Boolean(track) && !covered && (readers > 0 || recorder.active()) && (track === liveTrack || track === insetTrack());
}

function showActions() {
  document.body.classList.toggle('covered', covered);
  $('cover').setAttribute('aria-pressed', String(covered));
  $('cover').textContent = covered ? 'Uncover camera' : 'Cover camera';
  $('showThis').setAttribute('aria-pressed', String(showing));
  $('showThis').textContent = showing ? 'Stop showing' : 'Show something';
  $('showThis').disabled = !showing && !remoteReady();
  const recording = recorder.active();
  const seconds = recorder.seconds();
  $('record').setAttribute('aria-pressed', String(recording));
  setText('record', recording ? `Stop ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : 'Record');
  setText('actionNote', covered ? 'Others see a “Be right back” card.' : showing && !phoneShowing ? 'Switching to the back camera…' : '');
}

function runAction(action) {
  if (action === 'cover') setCover(!covered);
  else if (action === 'show') setShow(!showing);
  else if (action === 'record') toggleRecording();
  else if (action === 'photo') takePhoto();
  else if (action.startsWith('preset')) applyPreset(settings.presets[Number(action.slice(6)) - 1]);
}

// ---------- which camera ----------

// Points the pipeline at whichever camera has the main place, and the added picture at the other one.
function applySource() {
  const track = deskView() ? phoneVideo : secondMain() ? secondTrack() : firstTrack();
  const added = insetTrack();
  if (added !== (insetView.srcObject?.getVideoTracks()[0] || null)) {
    insetView.srcObject = added && new MediaStream([added]);
    if (added) insetView.play().catch(() => {});
  }
  if (track !== liveTrack) {
    liveTrack = track;
    if (track) startVideo(track).catch((error) => console.error(error));
    else {
      pump++;
      lastFrameAt = 0;
      $('preview').srcObject = null;
    }
  }
  showStatus();
  showZoom();
  showPicture();
  showActions();
  showOverlay();
  showSecond();
  link?.tell();
}

function closeWebcam(slot) {
  if (!slot.open) return;
  slot.open.track.onended = null;
  slot.open.track.stop();
  slot.open = null;
}

// The webcam a slot should hold, or nothing. One webcam cannot be both cameras.
function wantedWebcam(slot) {
  if (slot === cams.first) return settings.source === 'phone' ? '' : settings.source;
  return ['phone', 'guest', settings.source].includes(settings.second) ? '' : settings.second;
}

function syncWebcams() {
  for (const slot of Object.values(cams)) syncWebcam(slot).catch((error) => console.error(error));
}

// Opens a slot's webcam while someone can see it, here or in another app, and lets go of it otherwise.
async function syncWebcam(slot) {
  const id = wantedWebcam(slot);
  const needed = Boolean(id) && !idle();
  if (slot.open && (slot.open.id !== id || !needed)) closeWebcam(slot);
  if (!id) $(slot.note).hidden = true;
  if (!needed || slot.open || slot.opening === id) return applySource();

  slot.opening = id;
  slot.triedAt = performance.now();
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: id }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
    });
  } catch (error) {
    if (wantedWebcam(slot) === id) {
      $(slot.note).textContent =
        error.name === 'NotReadableError' ? 'Another app is using this webcam. Close it there; it is tried again every few seconds.' : 'This webcam is not connected.';
      $(slot.note).hidden = false;
    }
  }
  slot.opening = null;
  if (wantedWebcam(slot) !== id || slot.open) {
    stream?.getTracks().forEach((track) => track.stop());
    return syncWebcam(slot);
  }
  if (stream) {
    const track = stream.getVideoTracks()[0];
    slot.open = { id, track };
    track.onended = () => {
      closeWebcam(slot);
      applySource();
    };
    $(slot.note).hidden = true;
  }
  applySource();
}

async function listWebcams() {
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'videoinput' && device.label && !OWN_CAMERA.test(device.label));
  const missing = (id) => (id && !devices.some((device) => device.deviceId === id) ? [[id, 'Webcam (not connected)']] : []);
  fillSelect($('source'), [['phone', 'Phone'], ...missing(settings.source === 'phone' ? '' : settings.source)], devices, settings.source);
  const phones = [['', 'None'], ['phone', 'Another phone of mine'], ['guest', "A guest's phone"]];
  const others = devices.filter((device) => device.deviceId !== settings.source);
  fillSelect($('second'), [...phones, ...missing(['phone', 'guest', settings.source].includes(settings.second) ? '' : settings.second)], others, settings.second);
}

function chooseSource() {
  sendRemote();
  showOverlay();
  syncWebcams();
}

// ---------- the second camera ----------

function linkAddress() {
  return `${serverBase()}/${link.once ? '?guest' : ''}#${link.room}`;
}

// Opens the connection the second camera needs. A guest gets a new room each time, never the one the main phone uses.
async function openSecond() {
  link?.close();
  link = null;
  if (['phone', 'guest'].includes(settings.second)) {
    const once = settings.second === 'guest';
    if (!once && !settings.secondRoom) save({ secondRoom: newRoom() });
    link = openLink({
      base: serverBase(),
      room: once ? newRoom() : settings.secondRoom,
      once,
      onChange: secondChanged,
      control: () => ({ watching: true, idle: idle(), air: secondOnAir() }),
    });
    const address = linkAddress();
    api.qr(address).then((image) => link && linkAddress() === address && ($('linkQr').src = image));
  }
  secondChanged();
  syncWebcams();
}

function secondChanged() {
  applySource();
  buildLinkAudio();
}

function buildLinkAudio() {
  const output = chosenOutput('phoneAudioOut');
  const track = settings.secondSound && link?.mic ? link.audio : null;
  const wanted = track && output ? track.id + output : '';
  // Chromium only plays a connection's sound into the graph while an element holds on to it too.
  if ($('secondAudioTap').srcObject?.getAudioTracks()[0] !== (track || undefined)) $('secondAudioTap').srcObject = track && new MediaStream([track]);
  hearVoices();
  if ((linkRoute?.wanted || '') === wanted) return;
  closeRoute(linkRoute);
  linkRoute = null;
  if (!wanted) return;
  try {
    linkRoute = { ...openRoute(new MediaStream([track]), output, settings.phoneAudioDelay), wanted };
  } catch (error) {
    console.error(error);
  }
}

function showSecond() {
  $('secondBody').hidden = !settings.second;
  $('swapRow').hidden = settings.secondLayout === 'solo';
  $('secondSoundRow').hidden = $('linkBox').hidden = !link;
  if (!link) return;
  const { state, once } = link;
  const stuck = state === 'found' && performance.now() - link.since > 10000;
  const texts = {
    outdated: 'This pairing server is too old for guest links. It has to be updated first.',
    offline: 'Connecting to the pairing server…',
    waiting: once
      ? 'Send this link to your guest, or let them scan the code. It works for one phone, and stops when you end it or quit this app.'
      : 'Scan this with your other phone. It remembers this PC afterwards.',
    found: !stuck
      ? 'Connecting…'
      : once
        ? 'Your guest was found, but their video cannot get through. Ask them to turn off any VPN, or to switch between Wi-Fi and mobile data.'
        : NO_VIDEO,
    connected: `${once ? 'Your guest' : 'Your second phone'} is connected${secondOnAir() ? ' and on screen' : ''}.`,
  };
  setText('linkState', texts[state]);
  $('linkQr').hidden = $('linkCopy').hidden = state !== 'waiting';
  $('linkNew').hidden = state === 'outdated';
  $('linkEnd').hidden = !once || state === 'outdated';
}

// ---------- recording ----------

// Keeps a recording listening to whoever has a microphone on. Safe to call at any time.
function hearVoices() {
  if (!recorder.active()) return;
  recorder.hear('phone', settings.phoneMicOn && phoneMicLive() ? phoneTrack : null);
  recorder.hear('second', settings.secondSound && link?.mic ? link.audio : null);
}

// This PC's microphone for a recording, or null when it should have none.
async function recordingMicrophone() {
  const choice = settings.recordMic;
  if (!choice || (choice === 'auto' && settings.phoneMicOn && phoneMicLive() && phoneTrack)) return null;
  const deviceId = ['auto', 'default'].includes(choice) ? undefined : { exact: choice };
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { deviceId, echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
  } catch {
    toast('No microphone could be opened, so this has no sound from this PC.');
    return null;
  }
}

let recordingBusy = false;

async function toggleRecording() {
  if (recordingBusy) return;
  recordingBusy = true;
  try {
    if (recorder.active()) await finishRecording();
    else if (performance.now() - lastFrameAt > 1500) toast('There is no picture to record yet.');
    else {
      $('showFile').hidden = true;
      const microphone = await recordingMicrophone();
      try {
        await recorder.start({ upright: settings.upright, microphone, onFail: () => finishRecording('The recording stopped: its file could not be written.') });
      } catch (error) {
        microphone?.getTracks().forEach((track) => track.stop());
        throw error;
      }
      if (covered) recorder.cover();
      hearVoices();
    }
  } catch (error) {
    console.error(error);
    toast('The recording could not be started.');
  } finally {
    recordingBusy = false;
  }
  sendRemote();
  showActions();
}

async function finishRecording(problem) {
  await recorder.stop().catch((error) => console.error(error));
  $('showFile').hidden = false;
  toast(problem || 'Saved in Videos, Phone Cam Stream');
  sendRemote();
  showActions();
}

function takePhoto() {
  if (covered) return toast('Uncover the camera first.');
  if (performance.now() - lastFrameAt > 1500) return toast('There is no picture yet.');
  photoWanted = true;
}

// source is the finished picture, still to be turned and mirrored.
async function savePhoto(source, how) {
  try {
    await api.savePhoto(await photograph(source, how));
    $('showFile').hidden = false;
    toast('Photo saved and copied');
  } catch (error) {
    console.error(error);
    toast('The photo could not be saved.');
  }
}

// ---------- presets ----------

function showPresets() {
  $('presetNote').hidden = settings.presets.length > 0;
  $('presets').replaceChildren(
    ...settings.presets.map((preset, index) => {
      const row = document.createElement('div');
      const use = document.createElement('button');
      const remove = document.createElement('button');
      const name = document.createElement('span');
      const key = document.createElement('small');
      name.textContent = preset.name;
      key.textContent = settings.hotkeys ? `Ctrl+Alt+Shift+${index + 1}` : '';
      use.append(name, key);
      use.onclick = () => applyPreset(preset);
      remove.textContent = 'Remove';
      remove.className = use.className = 'small';
      remove.onclick = () => {
        save({ presets: settings.presets.filter((other) => other !== preset) });
        showPresets();
      };
      row.append(use, remove);
      return row;
    })
  );
}

function savePreset(name) {
  const preset = { name, values: Object.fromEntries(PRESET_KEYS.map((key) => [key, structuredClone(settings[key])])) };
  const at = settings.presets.findIndex((other) => other.name === name);
  if (at < 0 && settings.presets.length >= 9) return toast('Nine presets is the most. Remove one first.');
  save({ presets: at < 0 ? [...settings.presets, preset] : settings.presets.with(at, preset) });
  showPresets();
  toast(`Saved ${name}`);
}

function applyPreset(preset) {
  if (!preset) return;
  save(structuredClone(Object.fromEntries(PRESET_KEYS.filter((key) => key in preset.values).map((key) => [key, preset.values[key]]))));
  for (const refresh of refreshers) refresh();
  showBackground();
  listWebcams().catch(() => {});
  chooseSource();
  toast(preset.name);
}

// ---------- updates ----------

let updating = false;

// step: 'downloading', 'ready', or 'manual' when the app could not download it itself.
function showUpdate(version, step) {
  $('updateText').textContent = `Version ${version} is ${step === 'downloading' ? 'out and downloading' : step === 'ready' ? 'ready' : 'out'}.`;
  $('installUpdate').hidden = step !== 'ready';
  $('getUpdate').hidden = step !== 'manual';
  $('updateNotice').hidden = !settings.checkUpdates || version === settings.skippedVersion;
}

async function checkUpdates() {
  if (!settings.checkUpdates) return ($('updateNotice').hidden = true);
  if (updating) return;
  updating = true;
  try {
    const version = await api.checkUpdate();
    const wanted = () => settings.checkUpdates && version !== settings.skippedVersion;
    if (!version || !wanted()) return;
    $('skipUpdate').onclick = (event) => {
      event.preventDefault();
      save({ skippedVersion: version });
      $('updateNotice').hidden = true;
    };
    try {
      // A download would compete with the video of a call that is going on.
      while (readers) await new Promise((resolve) => setTimeout(resolve, 30000));
      if (!wanted()) return;
      showUpdate(version, 'downloading');
      await api.downloadUpdate();
      showUpdate(version, 'ready');
    } catch {
      showUpdate(version, 'manual');
    }
  } finally {
    updating = false;
  }
}

function installUpdate(event) {
  event.preventDefault();
  if (readers) return toast('An app is using the camera. Update when your call is over.');
  if (recorder.active()) return toast('Stop the recording first.');
  api.installUpdate();
}

async function useHotkeys() {
  const taken = await api.setHotkeys();
  $('hotkeyNote').textContent = `Another program already uses ${taken.map((key) => `Ctrl+Alt+Shift+${key}`).join(', ')}.`;
  $('hotkeyNote').hidden = !taken.length;
  showPresets();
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
  // The camera may have been covered while the frame was being copied.
  if (!covered) api.frames.send({ flags: frameFlags(), format, width, height }, scratch);
}

async function startVideo(track) {
  const id = ++pump;
  $('preview').srcObject = new MediaStream([track]);
  const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 2 }).readable.getReader();
  while (id === pump) {
    const { value: frame, done } = await reader.read();
    if (done) break;
    if (id !== pump) {
      frame.close();
      break;
    }
    try {
      lastFrameAt = performance.now();
      if (frame.displayWidth / frame.displayHeight !== sourceShape) {
        sourceShape = frame.displayWidth / frame.displayHeight;
        showZoom();
        showPicture();
      }
      const wanted = !covered && api.frames.wanted();
      if (wanted) lastSentAt = lastFrameAt;
      const recording = recorder.active();
      const photo = photoWanted && !covered;
      photoWanted = false;
      const how = { turns: turns(), mirror: mirrored() };
      let finished = frame;
      if (effects && (wanted || windowVisible || recording || photo)) {
        const result = picture.render(frame, pictureOptions(), wanted, windowVisible || recording || photo, photo);
        if (result) finished = $('processed');
        if (!result) {
          effectsFailed();
          if (wanted) await sendFrame(frame);
        } else if (result.bytes) {
          api.frames.send({ flags: frameFlags(), format: FORMAT_NV12, width: result.width, height: result.height }, result.bytes);
        }
      } else if (wanted) {
        await sendFrame(frame);
      }
      if (recording && covered) recorder.cover();
      else if (recording) recorder.draw(finished, how);
      if (photo) savePhoto(finished, how);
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
  const source = context.createMediaStreamSource(stream);
  source.connect(delay).connect(context.destination);
  const analyser = context.createAnalyser();
  source.connect(analyser);
  return { context, delay, analyser, sinkId };
}

// The device a "Send sound to" menu stands for. Its Automatic entry is the virtual cable, once there is one.
function chosenOutput(id) {
  if ($(id).value) return $(id).value;
  const cable = speakers.find((device) => /cable input/i.test(device.label)) || speakers.find((device) => CABLE_PATTERN.test(device.label));
  return cable?.deviceId || '';
}

// What other apps call the far end of a virtual cable. Empty for real speakers, which no app can listen to.
function appMicName(output) {
  const label = speakers.find((device) => device.deviceId === output)?.label || '';
  if (!CABLE_PATTERN.test(label)) return '';
  const [pattern, usual] = /voicemeeter/i.test(label) ? [/voicemeeter out/i, 'Voicemeeter Output'] : [/cable output/i, 'CABLE Output'];
  return microphones.find((device) => pattern.test(device.label))?.label || usual;
}

const shortName = (name) => name.replace(/ \(.*\)$/, '');

// Phone pages from before this was added don't say whether their mic is on, so there hearing something has to do.
function phoneMicLive() {
  return phoneMic ? phoneMic.on : phoneHeard;
}

function onPhoneMic(mic) {
  if (!mic || typeof mic !== 'object') return;
  const on = Boolean(mic.on);
  if (on && !phoneMic?.on) {
    phoneHeard = false;
    phoneMicSince = Date.now();
  }
  phoneMic = { on, name: String(mic.name || '').slice(0, 80) };
  hearVoices();
  showPhoneGuide();
}

function setText(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}

// Walks through the phone mic one step at a time, ticking off what the app can see is done.
function showPhoneGuide() {
  const output = chosenOutput('phoneAudioOut');
  const name = appMicName(output);
  const connected = pc?.connectionState === 'connected';
  const live = connected && phoneMicLive();
  $('phoneGuide').hidden = !settings.phoneMicOn || !output;

  const now = !connected ? 'stepPhone' : !live ? 'stepMic' : 'stepPick';
  $('stepPhone').className = connected ? 'done' : 'now';
  $('stepMic').className = live ? 'done' : now === 'stepMic' ? 'now' : '';
  $('stepPick').className = now === 'stepPick' ? 'now' : '';

  setText('stepPhoneText', connected ? 'Phone connected' : 'Connect your phone');
  setText('stepMicText', live ? 'Phone mic is on' : 'Tap Mic on your phone');
  $('meter').hidden = !live;
  let note = '';
  if (live && phoneHeard) note = phoneMic?.name && !/^default$/i.test(phoneMic.name) ? `Using ${phoneMic.name}` : 'Speak and the bar moves.';
  else if (live) note = Date.now() - phoneMicSince > 5000 ? 'No sound yet. If you use a wireless mic, check that it is switched on.' : 'Say something to test it.';
  setText('stepMicNote', note);

  setText('stepPickText', name ? 'In your video app, choose this microphone:' : 'Playing through your speakers or headphones. For other apps to hear it, set “Send sound to” to Automatic under More options.');
  setText('micName', name);
  $('micName').hidden = $('stepPickNote').hidden = !name;

  $('usageMic').hidden = !(settings.phoneMicOn && live && name);
  setText('usageMicName', shortName(name));
}

function showLevel() {
  if (!phoneRoute || !windowVisible) return;
  const samples = new Float32Array(phoneRoute.analyser.fftSize);
  phoneRoute.analyser.getFloatTimeDomainData(samples);
  const peak = samples.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
  if (peak > 0.003 && !phoneHeard) {
    phoneHeard = true;
    showPhoneGuide();
  }
  const level = peak ? Math.min(1, Math.max(0, 1 + (20 * Math.log10(peak)) / 60)) : 0;
  $('meterLevel').style.transform = `scaleX(${level.toFixed(3)})`;
}

function setRouteDelay(route, delayMs) {
  route?.delay.delayTime.setTargetAtTime(delayMs / 1000, route.context.currentTime, 0.05);
}

function buildPhoneAudio() {
  closeRoute(phoneRoute);
  phoneRoute = null;
  // Chromium only plays a connection's sound into the graph while an element holds on to it too.
  $('phoneAudioTap').srcObject = phoneTrack && new MediaStream([phoneTrack]);
  showPhoneGuide();
  hearVoices();
  buildLinkAudio();
  const output = chosenOutput('phoneAudioOut');
  if (!phoneTrack || !settings.phoneMicOn || !output) return;
  try {
    phoneRoute = openRoute(new MediaStream([phoneTrack]), output, settings.phoneAudioDelay);
  } catch {
    toast('That audio output could not be opened.');
  }
}

async function buildMicDelay() {
  closeRoute(micRoute);
  micRoute = null;
  $('micDelayBody').hidden = !settings.micDelayOn;
  $('micWarning').hidden = $('micPick').hidden = true;
  if (!settings.micDelayOn) return;

  const output = chosenOutput('micOut');
  if (!output) {
    $('micWarning').textContent = 'Install VB-CABLE first, at the top of this tab.';
    $('micWarning').hidden = false;
    return;
  }
  const name = appMicName(output);
  $('micPickName').textContent = shortName(name);
  $('micPick').hidden = !name;
  if (!name) {
    $('micWarning').textContent = 'That looks like speakers or headphones, so you would hear yourself. Choose Automatic instead.';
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
    micRoute = { ...openRoute(capture, output, settings.micDelay), capture };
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
  speakers = devices.filter((device) => device.kind === 'audiooutput');
  microphones = devices.filter((device) => device.kind === 'audioinput');
  fillSelect($('phoneAudioOut'), [['', 'Automatic'], ['default', 'Default speakers']], speakers, settings.phoneAudioOut);
  fillSelect($('micIn'), [['default', 'Default microphone']], microphones, settings.micIn);
  fillSelect($('recordMic'), [['auto', 'Automatic'], ['', 'None'], ['default', 'Default microphone']], microphones, settings.recordMic);
  fillSelect($('micOut'), [['', 'Automatic']], speakers, settings.micOut);
  $('cableNote').hidden = speakers.some((device) => CABLE_PATTERN.test(device.label));
  showPhoneGuide();
}

// ---------- the call on the phone's screen ----------

function showCall() {
  $('callOn').hidden = !call;
  $('callOff').hidden = Boolean(call);
  if (!call) return;
  setText('callName', call.name);
  const connected = pc?.connectionState === 'connected';
  setText(
    'callNote',
    !connected
      ? 'It will show up once your phone is connected.'
      : callTransceiver
        ? 'Showing on your phone.'
        : 'The page on your phone is too old for this. Reload it.'
  );
}

// Puts the chosen window on the connection. The phone always leaves room for it, so nothing has to be negotiated again.
async function sendCall() {
  showCall();
  if (!callTransceiver) return;
  const { sender } = callTransceiver;
  const id = session;
  await sender.replaceTrack(call?.track || null);
  if (id !== session) return;
  sendRemote();
  const parameters = sender.getParameters();
  if (!call || !parameters.encodings?.length) return;
  parameters.encodings[0].maxBitrate = CALL_MBPS * 1e6;
  await sender.setParameters(parameters).catch(() => {});
}

function stopCall() {
  if (!call) return;
  call.track.onended = null;
  call.track.stop();
  call = null;
  sendCall().catch((error) => console.error(error));
}

async function startCall(source) {
  let track;
  try {
    await api.pickWindow(source);
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 }, cursor: 'never' },
      audio: false,
    });
    track = stream.getVideoTracks()[0];
  } catch (error) {
    console.error(error);
    return toast('That window could not be shown.');
  }
  stopCall();
  // Faces, not slides: keep it moving smoothly rather than holding every pixel.
  track.contentHint = 'motion';
  track.onended = () => {
    stopCall();
    toast('The call window was closed.');
  };
  call = { track, name: source.name };
  $('windows').hidden = true;
  await sendCall();
}

async function chooseWindow() {
  const sources = await api.windows();
  $('windows').replaceChildren(
    ...sources.map((source) => {
      const button = document.createElement('button');
      const image = document.createElement('img');
      const name = document.createElement('span');
      image.src = source.thumbnail;
      image.alt = '';
      name.textContent = button.title = source.name;
      button.append(image, name);
      button.onclick = () => startCall(source).catch((error) => console.error(error));
      return button;
    })
  );
  $('windows').hidden = !sources.length;
  $('windowsNote').hidden = Boolean(sources.length);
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
  callTransceiver = null;
  pendingCandidates = [];
  phoneTrack = null;
  phoneVideo = null;
  phoneCamera = true;
  phoneShowing = false;
  phoneMic = null;
  phoneHeard = false;
  lastStats = null;
  phoneTurns = 0;
  phoneZoom = null;
  pairingOpen = false;
  buildPhoneAudio();
  $('stats').hidden = true;
  showCall();
  applySource();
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
    if (event.track.kind === 'video') {
      phoneVideo = event.track;
      applySource();
    } else {
      phoneTrack = event.track;
      buildPhoneAudio();
    }
  };
  pc.onconnectionstatechange = () => {
    if (pc !== active) return;
    showPhoneGuide();
    showCall();
    showActions();
    if (pc.connectionState === 'connected') {
      waitingFor('');
      setStatus('Live', 'live');
    }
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
    const sdp = await answerOffer(pc, data.sdp, () => {
      // The phone's camera comes first; a second video slot is where it wants the call window.
      callTransceiver = pc.getTransceivers().filter((transceiver) => transceiver.receiver.track.kind === 'video')[1] || null;
      if (!callTransceiver) return;
      callTransceiver.direction = 'sendonly';
      // Phones decode H.264 in hardware, which matters while they are also encoding their own camera.
      const codecs = RTCRtpSender.getCapabilities('video').codecs;
      const isH264 = (codec) => codec.mimeType === 'video/H264';
      try {
        callTransceiver.setCodecPreferences([...codecs.filter(isH264), ...codecs.filter((codec) => !isH264(codec))]);
      } catch {}
    });
    signal({ kind: 'answer', session, sdp });
    await sendCall();
    for (const candidate of pendingCandidates.splice(0)) await pc.addIceCandidate(candidate).catch(() => {});
  } else if (data.kind === 'candidate' && pc && data.session === session) {
    if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
    else pendingCandidates.push(data.candidate);
  } else if (data.kind === 'state' && data.session === session) {
    phoneTurns = (Math.round(Number(data.rotation) / 90) || 0) & 3;
    onPhoneZoom(data.zoom);
    onPhoneMic(data.mic);
    const camera = data.camera !== false;
    if (Boolean(data.showing) !== phoneShowing || camera !== phoneCamera) {
      phoneShowing = Boolean(data.showing);
      phoneCamera = camera;
      applySource();
    }
  } else if (data.kind === 'command' && data.session === session) {
    if (typeof data.cover === 'boolean') setCover(data.cover);
    if (typeof data.show === 'boolean') setShow(data.show);
  }
}

async function connect() {
  const previous = socket;
  socket = null;
  previous?.close();
  closePeer();
  setStatus('Connecting to the pairing server', '');
  waitingFor('server');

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
    if (message.iceServers) iceServers = message.iceServers;
    if (message.type === 'joined') {
      waitingFor(message.peer ? 'video' : '');
      setStatus(message.peer ? 'Phone found' : 'Waiting for phone', '');
    } else if (message.type === 'peer') {
      if (!message.present) closePeer();
      waitingFor(message.present ? 'video' : '');
      setStatus(message.present ? 'Phone found' : 'Waiting for phone', '');
    } else if (message.type === 'signal') {
      signalQueue = signalQueue.then(() => onSignal(message.data)).catch((error) => console.error(error));
    }
  };
  active.onclose = (event) => {
    if (socket !== active) return;
    if (event.code === 4001) {
      waitingFor('');
      return setStatus('Opened in another window', 'bad');
    }
    if (pc?.connectionState !== 'connected') {
      waitingFor('server');
      setStatus('Cannot reach the pairing server. Retrying', 'bad');
    }
    socketRetry = Math.min(socketRetry + 1, 5);
    setTimeout(() => socket === active && connect(), socketRetry * 1000);
  };
}

async function pollStats() {
  const live = showOverlay();
  showPhoneGuide();
  showStatus();
  showActions();
  showSecond();
  for (const slot of Object.values(cams)) {
    if (wantedWebcam(slot) && !slot.open && performance.now() - slot.triedAt > 5000) syncWebcam(slot).catch((error) => console.error(error));
  }
  if (!phoneActive()) {
    const { width = 0, height = 0, frameRate } = liveTrack?.getSettings() || {};
    $('stats').textContent = [`${width}×${height}`, `${Math.round(frameRate || 0)} fps`, ...(effects && picture.cost() ? [`effects ${picture.cost().toFixed(1)} ms`] : [])].join(' · ');
    $('stats').hidden = !liveTrack || !live;
    return;
  }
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
  const show = () => ($(id).checked = Boolean(settings[id]));
  refreshers.push(show);
  show();
  $(id).onchange = () => {
    save({ [id]: $(id).checked });
    after?.();
  };
}

function bindSelect(id, after) {
  const show = () => ($(id).value = settings[id]);
  refreshers.push(show);
  show();
  $(id).onchange = () => {
    save({ [id]: $(id).value });
    after?.();
  };
}

// A button that turns something a quarter further each time.
function bindTurn(id) {
  const show = () => ($(id).textContent = `${settings[id] * 90}°`);
  show();
  $(id).onclick = () => {
    save({ [id]: (settings[id] + 1) & 3 });
    show();
    showPicture();
  };
}

// The picture behind "My own picture". Huge ones are made smaller first: no frame shows more than this.
async function useImage(bytes) {
  const image = await createImageBitmap(new Blob([bytes]));
  const scale = Math.min(1, 2560 / Math.max(image.width, image.height));
  const fitted = await createImageBitmap(image, { resizeWidth: Math.round(image.width * scale), resizeHeight: Math.round(image.height * scale), resizeQuality: 'high' });
  image.close();
  picture.setBackdropImage(fitted);
}

async function chooseImage() {
  const bytes = await api.chooseBackdrop();
  if (!bytes) return;
  await useImage(bytes);
  await api.keepBackdrop(bytes);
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
  const refresh = () => {
    input.value = settings[id];
    show();
  };
  refreshers.push(refresh);
  refresh();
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

function showPane(name) {
  for (const tab of document.querySelectorAll('.tabs button')) tab.setAttribute('aria-selected', tab.dataset.pane === name);
  for (const pane of document.querySelectorAll('.pane')) pane.hidden = pane.id !== `${name}Pane`;
}

// The accent keeps the color in the stylesheet until one is picked here.
function showAccent() {
  const root = document.documentElement;
  const picked = /^#[0-9a-f]{6}$/i.test(settings.accent);
  if (picked) root.style.setProperty('--accent', settings.accent);
  else root.style.removeProperty('--accent');
  $('accent').value = getComputedStyle(root).getPropertyValue('--accent').trim();
  $('resetAccent').hidden = !picked;
}

function showCamera(state) {
  $('cameraNotice').hidden = state.state !== 'error';
  $('cameraNotice').textContent = state.detail;
  $('usage').hidden = state.state === 'error';
}

async function init() {
  if (!settings.room) save({ room: newRoom() });

  const tabs = [...document.querySelectorAll('.tabs button')];
  showPane(tabs.some((tab) => tab.dataset.pane === settings.pane) ? settings.pane : tabs[0].dataset.pane);
  for (const tab of tabs) {
    tab.onclick = () => {
      save({ pane: tab.dataset.pane });
      showPane(settings.pane);
    };
  }
  $('appearance').value = ['light', 'dark'].includes(settings.appearance) ? settings.appearance : 'system';
  $('appearance').onchange = () => save({ appearance: $('appearance').value });
  showAccent();
  $('accent').oninput = () => {
    save({ accent: $('accent').value });
    showAccent();
  };
  $('resetAccent').onclick = (event) => {
    event.preventDefault();
    save({ accent: '' });
    showAccent();
  };

  const place = () => {
    showZoom();
    showPicture();
  };
  bindToggle('fill', place);
  const showUpright = () => ($('uprightNote').hidden = !settings.upright);
  refreshers.push(showUpright);
  showUpright();
  bindToggle('upright', () => {
    showUpright();
    place();
  });
  bindSelect('secondLayout', applySource);
  bindToggle('secondSwapped', applySource);
  bindToggle('secondSound', buildLinkAudio);
  bindSelect('recordMic');
  $('deskStyle').append(new Option('Off', ''), ...Object.entries(STYLES).map(([name, label]) => new Option(label, name)));
  bindSelect('deskStyle', showPicture);
  bindTurn('secondRotate');
  bindTurn('deskRotate');
  if (settings.second === 'guest') save({ second: '' });
  $('second').onchange = () => {
    if (link?.once && link.state === 'connected' && !confirm("End your guest's connection?")) return ($('second').value = settings.second);
    save({ second: $('second').value });
    openSecond();
  };
  $('linkCopy').onclick = async () => {
    await navigator.clipboard.writeText(linkAddress());
    toast('Link copied');
  };
  $('linkNew').onclick = () => {
    const question = link.once ? 'Make a new link? The current one stops working.' : 'Create a new code? Your second phone will need to scan it again.';
    if (!confirm(question)) return;
    save({ secondRoom: null });
    openSecond();
  };
  $('linkEnd').onclick = () => {
    save({ second: '' });
    $('second').value = '';
    openSecond();
  };
  $('record').onclick = toggleRecording;
  $('photo').onclick = takePhoto;
  $('showFile').onclick = (event) => {
    event.preventDefault();
    api.showFile();
  };
  const showTag = () => {
    $('tagRows').hidden = !settings.tagOn;
    showPicture();
  };
  bindToggle('tagOn', showTag);
  for (const id of ['tagName', 'tagTitle']) {
    $(id).value = settings[id];
    $(id).oninput = () => {
      save({ [id]: $(id).value });
      showPicture();
    };
  }
  showTag();
  $('chooseImage').onclick = () => chooseImage().catch(() => toast('That picture could not be opened.'));
  api.backdropImage().then((bytes) => bytes && useImage(bytes)).catch((error) => console.error(error));
  bindToggle('mirror', showPicture);
  bindToggle('showCorner', showPicture);
  bindToggle('autoFrame', () => {
    showBackground();
    showZoom();
  });
  bindToggle('hotkeys', useHotkeys);
  $('installUpdate').onclick = installUpdate;
  bindToggle('checkUpdates', () => checkUpdates().catch(() => {}));
  bindSlider('straighten', (value) => (value ? String(value) : 'Off'), showPicture);
  $('cover').onclick = () => setCover(!covered);
  $('showThis').onclick = () => setShow(!showing);
  $('source').onchange = () => {
    save({ source: $('source').value });
    listWebcams().catch(() => {});
    chooseSource();
  };
  $('presetForm').onsubmit = (event) => {
    event.preventDefault();
    const name = $('presetName').value.trim();
    if (!name) return $('presetName').focus();
    savePreset(name);
    $('presetName').value = '';
  };
  if (!Array.isArray(settings.presets)) settings.presets = [];
  api.onAction(runAction);
  useHotkeys().catch((error) => console.error(error));
  checkUpdates().catch(() => {});
  setInterval(() => checkUpdates().catch(() => {}), 24 * 3600 * 1000);
  bindToggle('closeToTray');
  bindToggle('launchAtLogin');
  bindToggle('phoneMicOn', buildPhoneAudio);
  bindToggle('micDelayOn', buildMicDelay);
  bindDelay('phoneAudioDelay', () => phoneRoute);
  bindDelay('micDelay', () => micRoute);
  settings.rotate = Number(settings.rotate) & 3;
  settings.zoom = Math.min(4, Math.max(1, Number(settings.zoom) || 1));
  settings.panX = Math.min(1, Math.max(-1, Number(settings.panX) || 0));
  settings.panY = Math.min(1, Math.max(-1, Number(settings.panY) || 0));
  bindPan();

  const signed = (value) => (value > 0 ? `+${value}` : String(value));
  bindSlider('sharpen', (value) => (value ? String(value) : 'Off'), showPicture);
  bindSlider('blurAmount', String, showPicture);
  for (const id of COLOR) bindSlider(id, signed, showPicture);

  const valid = Array.isArray(settings.backdropColors) && settings.backdropColors.length === 3 && settings.backdropColors.every((color) => /^#[0-9a-f]{6}$/i.test(color));
  if (!valid) settings.backdropColors = [...PALETTES.Dusk];
  if (settings.background !== 'blur' && !BACKDROPS[settings.background]) settings.background = 'none';
  const backdrops = document.createElement('optgroup');
  backdrops.label = 'Backdrops';
  backdrops.append(...Object.entries(BACKDROPS).map(([name, { label }]) => new Option(label, name)));
  $('background').append(new Option('Original', 'none'), new Option('Blurred', 'blur'), backdrops);
  $('background').value = settings.background;
  $('background').onchange = () => {
    save({ background: $('background').value });
    showBackground();
    if (settings.background === 'image') api.backdropImage().then((bytes) => bytes || $('chooseImage').click());
  };
  const custom = new Option('Custom', '');
  custom.hidden = true;
  $('palette').append(...Object.keys(PALETTES).map((name) => new Option(name, name)), custom);
  $('palette').onchange = () => {
    save({ backdropColors: [...PALETTES[$('palette').value]] });
    showBackground();
  };
  settings.backdropColors.forEach((_, index) => {
    $(`color${index}`).oninput = () => {
      save({ backdropColors: settings.backdropColors.with(index, $(`color${index}`).value) });
      showBackground();
    };
  });
  bindSlider('backdropMotion', (value) => (value ? String(value) : 'Still'), showPicture);
  bindSlider('backdropSize', String, showPicture);
  bindSlider('backdropGrain', (value) => (value ? String(value) : 'Off'), showPicture);
  refreshers.push(() => {
    $('look').value = settings.look;
    $('background').value = settings.background;
  });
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
  api.onVisible((visible) => {
    windowVisible = visible;
    sendRemote();
    syncWebcams();
  });
  windowVisible = await api.visible();
  showZoom();
  showBackground();
  $('rotateLeft').onclick = () => {
    save({ rotate: (settings.rotate + 3) & 3 });
    place();
  };
  $('rotateRight').onclick = () => {
    save({ rotate: (settings.rotate + 1) & 3 });
    place();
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
  $('callChoose').onclick = $('callChange').onclick = () => chooseWindow().catch((error) => console.error(error));
  $('callStop').onclick = stopCall;
  $('installCable').onclick = async () => {
    if (!(await api.installCable())) toast('The VB-CABLE setup could not be started.');
  };
  $('soundSettings').onclick = (event) => {
    event.preventDefault();
    api.openSoundSettings();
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
    openSecond();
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
    // An app that just opened the camera has no last picture to hold on to.
    if (count > readers) lastSentAt = 0;
    readers = count;
    sendPlaceholder();
    sendRemote();
    syncWebcams();
  });
  $('version').textContent = `Version ${await api.version()}`;

  await listAudioDevices();
  await listWebcams();
  openSecond();
  navigator.mediaDevices.addEventListener('devicechange', async () => {
    await listWebcams();
    cams.first.triedAt = cams.second.triedAt = 0;
    await listAudioDevices();
    if ((phoneRoute?.sinkId || '') !== chosenOutput('phoneAudioOut')) buildPhoneAudio();
    buildMicDelay();
  });
  buildMicDelay();

  await showPairing();
  connect();
  setInterval(() => pollStats().catch(() => {}), 1000);
  setInterval(sendPlaceholder, 500);
  setInterval(showLevel, 100);
}

init();
