// The desktop end of a connection to a phone. The main phone's connection lives in renderer.js; this is what it shares with
// a second camera, and the second camera itself: another phone of yours, or a guest's phone opened from a one-time link.

const ORIENTATION_EXTENSION = 'urn:3gpp:video-orientation';

// Takes a phone's offer and returns the answer. prepare can adjust the connection in between.
export async function answerOffer(pc, sdp, prepare) {
  await pc.setRemoteDescription({ type: 'offer', sdp });

  // Without this the phone may send sideways pixels plus a rotation flag; dropping it makes the phone rotate them itself.
  for (const transceiver of pc.getTransceivers()) {
    const extensions = transceiver.getHeaderExtensionsToNegotiate?.();
    if (!extensions) continue;
    for (const extension of extensions) if (extension.uri === ORIENTATION_EXTENSION) extension.direction = 'stopped';
    try {
      transceiver.setHeaderExtensionsToNegotiate(extensions);
    } catch {}
  }
  prepare?.();

  const answer = await pc.createAnswer();
  const cleaned = answer.sdp.replace(new RegExp(`a=extmap:\\d+ ${ORIENTATION_EXTENSION}\\r\\n`, 'g'), '');
  await pc.setLocalDescription({ type: 'answer', sdp: cleaned });
  return pc.localDescription.sdp;
}

export function newRoom() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_');
}

// A second camera. state is 'offline', 'waiting' (nobody there yet), 'found' (there, no video yet), 'connected', or
// 'outdated' when the pairing server is from before guest links and would treat one like any other.
// once makes the room a guest's: the server lets in a single phone, and close() ends it for good.
// onChange is called whenever anything here changes, and control() returns what the phone should be told.
export function openLink({ base, room, once, onChange, control }) {
  const link = { room, once, state: 'offline', since: performance.now(), video: null, audio: null, mic: false, turns: 0 };
  let socket = null;
  let pc = null;
  let session = null;
  let pending = [];
  let iceServers = [];
  let retry = 0;
  let closed = false;
  let queue = Promise.resolve();

  function change(state) {
    if (state && state !== link.state) {
      link.state = state;
      link.since = performance.now();
    }
    if (!closed) onChange();
  }

  function signal(data) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'signal', data }));
  }

  function drop() {
    if (pc) {
      pc.ontrack = pc.onicecandidate = pc.onconnectionstatechange = null;
      pc.close();
    }
    pc = session = link.video = link.audio = null;
    link.mic = false;
    link.turns = 0;
    pending = [];
  }

  function accept(id) {
    drop();
    session = id;
    pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
    const active = pc;
    pc.onicecandidate = (event) => event.candidate && signal({ kind: 'candidate', session: id, candidate: event.candidate.toJSON() });
    pc.ontrack = ({ track, receiver }) => {
      try {
        receiver.jitterBufferTarget = 0;
      } catch {}
      if (track.kind === 'video' && !link.video) {
        link.video = track;
      } else if (track.kind === 'audio') link.audio = track;
      change();
    };
    pc.onconnectionstatechange = () => {
      if (pc !== active) return;
      if (pc.connectionState === 'connected') {
        change('connected');
        link.tell();
      } else if (pc.connectionState === 'failed') {
        drop();
        change('found');
      }
    };
  }

  async function onSignal(data) {
    if (data.kind === 'offer') {
      if (data.session !== session) {
        accept(data.session);
        change('found');
      }
      signal({ kind: 'answer', session, sdp: await answerOffer(pc, data.sdp) });
      for (const candidate of pending.splice(0)) await pc.addIceCandidate(candidate).catch(() => {});
      return;
    }
    if (!pc || data.session !== session) return;
    if (data.kind === 'candidate') {
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
      else pending.push(data.candidate);
    } else if (data.kind === 'state') {
      link.turns = (Math.round(Number(data.rotation) / 90) || 0) & 3;
      link.mic = Boolean(data.mic?.on);
      change();
    }
  }

  function connect() {
    if (closed) return;
    const active = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`);
    socket = active;
    active.onopen = () => {
      retry = 0;
      active.send(JSON.stringify({ type: 'join', room, role: 'desktop', once }));
    };
    active.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.iceServers) iceServers = message.iceServers;
      if (message.type === 'signal') {
        queue = queue.then(() => !closed && onSignal(message.data)).catch((error) => console.error(error));
        return;
      }
      if (message.type === 'joined' && once && !message.iceServers) {
        change('outdated');
        return link.close();
      }
      // The server coming back does not disturb video that kept flowing without it.
      if (message.type === 'joined' && link.state === 'connected') return;
      const present = message.type === 'joined' ? message.peer : message.present;
      if (!present) drop();
      change(present ? 'found' : 'waiting');
    };
    active.onclose = () => {
      if (closed || socket !== active) return;
      if (link.state !== 'connected') change('offline');
      retry = Math.min(retry + 1, 5);
      setTimeout(connect, retry * 1000);
    };
  }

  link.tell = () => session && signal({ kind: 'control', session, ...control() });
  link.close = () => {
    closed = true;
    if (once && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'end' }));
    socket?.close();
    drop();
  };
  connect();
  return link;
}
