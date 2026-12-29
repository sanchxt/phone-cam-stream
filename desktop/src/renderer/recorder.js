// Records what others see to a file, and takes photos of it.
// Everything is drawn onto a canvas of one fixed shape first: the picture arrives unturned and unmirrored, because the
// virtual camera does that last, and a recording cannot change size halfway.

const TYPES = [
  ['mp4', 'video/mp4;codecs=avc1.640028,mp4a.40.2'],
  ['mp4', 'video/mp4;codecs=avc1.640028,opus'],
  ['webm', 'video/webm;codecs=vp8,opus'],
];
const MBPS = 12;

function sizeOf(source) {
  return [source.displayWidth || source.width, source.displayHeight || source.height];
}

// Draws a picture turned and mirrored the way it should be seen, as large as fits.
function place(context, source, { turns, mirror }) {
  const { width, height } = context.canvas;
  const [across, down] = sizeOf(source);
  const [wide, high] = turns % 2 ? [down, across] : [across, down];
  const scale = Math.min(width / wide, height / high);
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.fillStyle = '#000';
  context.fillRect(0, 0, width, height);
  context.translate(width / 2, height / 2);
  context.scale(mirror ? -scale : scale, scale);
  context.rotate((turns * Math.PI) / 2);
  context.drawImage(source, -across / 2, -down / 2, across, down);
}

// how is the same as for the recorder's draw. Resolves to the photo as a PNG.
export async function photograph(source, how) {
  const [across, down] = sizeOf(source);
  const canvas = how.turns % 2 ? new OffscreenCanvas(down, across) : new OffscreenCanvas(across, down);
  place(canvas.getContext('2d'), source, how);
  return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
}

// files has open(extension), write(bytes) and close(), which returns where the file is.
export function createRecorder(files) {
  let recorder = null;
  let context = null;
  let sound = null;
  let mixer = null;
  let own = null;
  let startedAt = 0;
  const heard = new Map();

  // Adds a sound by name, swaps it for another track, or drops it when there is none.
  function hear(name, track) {
    if (!mixer || heard.get(name)?.track === track) return;
    heard.get(name)?.node.disconnect();
    heard.delete(name);
    if (!track) return;
    const node = sound.createMediaStreamSource(new MediaStream([track]));
    node.connect(mixer);
    heard.set(name, { track, node });
  }

  // microphone is a stream that belongs to this recording and ends with it, or null.
  async function start({ upright, microphone, onFail }) {
    const [extension, type] = TYPES.find(([, name]) => MediaRecorder.isTypeSupported(name)) || [];
    if (!type) throw new Error('No supported recording format');
    await files.open(extension);
    const canvas = Object.assign(document.createElement('canvas'), upright ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 });
    context = canvas.getContext('2d', { alpha: false });
    context.fillRect(0, 0, canvas.width, canvas.height);
    sound = new AudioContext();
    mixer = sound.createMediaStreamDestination();
    // Silence that never stops: with no sound at all to write, the file writer holds the picture back as well.
    const silence = new ConstantSourceNode(sound, { offset: 0 });
    silence.connect(mixer);
    silence.start();
    own = microphone;
    if (own) hear('microphone', own.getAudioTracks()[0]);

    const stream = new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...mixer.stream.getAudioTracks()]);
    const active = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: MBPS * 1e6, audioBitsPerSecond: 160000, videoKeyFrameIntervalDuration: 1000 });
    const fail = (error) => {
      console.error(error);
      if (recorder === active) onFail();
    };
    // Written as it goes, one piece after another, so a crash loses the last moments and not everything. An MP4 only
    // grows at a full picture, hence one every second.
    active.writing = Promise.resolve();
    active.ondataavailable = ({ data }) => {
      if (data.size) active.writing = active.writing.then(async () => files.write(new Uint8Array(await data.arrayBuffer()))).catch(fail);
    };
    active.onerror = (event) => fail(event.error);
    active.start(1000);
    recorder = active;
    startedAt = performance.now();
  }

  // Resolves to where the recording is.
  async function stop() {
    const ending = recorder;
    if (!ending) return '';
    recorder = null;
    if (ending.state !== 'inactive') {
      const stopped = new Promise((resolve) => (ending.onstop = resolve));
      ending.stop();
      await stopped;
    }
    await ending.writing;
    for (const track of [...ending.stream.getTracks(), ...(own?.getTracks() || [])]) track.stop();
    heard.clear();
    await sound.close().catch(() => {});
    own = mixer = sound = context = null;
    return files.close();
  }

  return {
    start,
    stop,
    hear,
    active: () => Boolean(recorder),
    seconds: () => (recorder ? Math.floor((performance.now() - startedAt) / 1000) : 0),
    // how: turns (0-3) and mirror, as the virtual camera will apply them.
    draw: (source, how) => recorder && place(context, source, how),
    // A covered camera is covered in the recording too.
    cover() {
      if (!recorder) return;
      const { width, height } = context.canvas;
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.fillStyle = '#141312';
      context.fillRect(0, 0, width, height);
      context.fillStyle = '#ecebe7';
      context.font = '600 64px "Segoe UI Variable Display", "Segoe UI", sans-serif';
      context.textAlign = 'center';
      context.fillText('Be right back', width / 2, height / 2);
    },
  };
}
