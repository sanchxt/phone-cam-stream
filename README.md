# Phone Cam Stream

Use your phone's camera as a real webcam on Windows. The phone side is a web page, so there is no phone app to install, no watermark and no resolution paywall.

- **Phone:** open a page in the browser and tap **Start camera**.
- **PC:** a small desktop app receives the video and registers a camera called **Phone Cam Stream**, which shows up in Zoom, Discord, OBS, Teams, browsers and anything else that lists webcams.
- **Quality is set from the phone:** 720p to 4K, 24/30/60 fps, bitrate, codec, lens, zoom and light.
- **The picture is finished on the PC:** zoom, sharpening, color (looks, brightness, contrast, saturation, warmth, tint) background blur and drawn backdrops, all in the desktop app.
- **Works with webcams too:** pick a USB webcam or capture card as the camera, and it gets the same picture tools.
- **Follow me:** zooms and moves to keep you in the picture.
- **Show something:** one tap hands the picture to the phone's back camera, for a page, a product or your desk.
- **Cover the camera** from the PC, the phone or a shortcut, and save your setups as presets.
- **See the call on your phone:** show your Zoom or Meet window next to the phone's front camera, so looking at people is looking at the lens.
- **Audio (optional):** send the phone's microphone to the PC, or delay your PC microphone so it lines up with the video.

Video travels directly between the phone and the PC over your Wi-Fi (WebRTC, encrypted). The pairing server only helps the two find each other.

## Requirements

- Windows 11 (the virtual camera uses an API that Windows 10 does not have)
- A phone with a current browser: Safari on iPhone, Chrome on Android
- Phone and PC on the same network for the best quality

## Install

1. Download `PhoneCamStream-Setup-x.y.z.exe` from the [latest release](https://github.com/sanchxt/phone-cam-stream/releases/latest) and run it. The installer is not code-signed yet, so Windows SmartScreen will ask you to confirm (**More info → Run anyway**). It needs admin rights once, to register the virtual camera.
2. Open **Phone Cam Stream**. It shows a QR code.
3. Scan the code with your phone and tap **Start camera**. Allow camera access.
4. In your video app, choose **Phone Cam Stream** as the camera.

The installer lets you choose the folder. If you install to a drive other than the Windows drive, the app also keeps its settings and cache in a `data` folder beside itself instead of in your user profile.

The app downloads new versions by itself and tells you when one is ready. **Restart and update** installs it, and Windows asks for permission each time. Your settings and pairing are kept.

The phone remembers the PC. Next time, open the page again (add it to your home screen for one-tap access) with the desktop app running.

## Things to know

- **Keep the page open and the screen on.** Browsers stop the camera when the page goes to the background or the phone locks. The page keeps the screen awake for you; **Dim** blacks out the screen to save battery while streaming. Plug the phone in for long sessions.
- **What you get depends on the phone.** The page asks for the resolution and frame rate you pick, and shows what the camera actually delivered. Recent iPhones do 1080p at 60 fps from the back camera; 4K depends on the model and browser version.
- **Every iPhone browser is Safari underneath,** so Chrome or Firefox on iOS behave the same as Safari.
- **The picture turns with the phone.** Hold it sideways for a normal 16:9 picture, even with Portrait Orientation Lock on (the page asks for motion access for this). If it ever comes out sideways, use **Rotate** on the phone or in the desktop app.
- **Full screen:** the button at the top of the phone page hides the browser's bars, which helps most when the phone is sideways. iPhones do not offer this to web pages; add the page to your home screen instead.
- **Portrait works,** with black bars at the sides. Turn on **Fill the frame** in the desktop app to crop instead.
- **Zoom works from either side.** The slider in the desktop app drives the phone's own camera zoom when the phone's browser offers it, and the two sliders stay in step. Otherwise it crops the picture on the PC, up to 4×, and you can drag the preview to choose which part is shown (double-click it to center again).
- **Effects run on the PC's graphics card** and only while one is switched on; with everything off, frames go straight through as before. Background blur and backdrops find you with a small on-device model, so nothing leaves the PC. The top bar shows what the effects cost per frame. Double-click a slider to reset it.
- **Backdrops replace your background** with something drawn: a solid color, a gradient, a glow, a halo, drifting color, waves, map contours, dots, ripples or squared paper. Each uses at most three colors, which you can pick yourself or take from a palette, and you can set how fast it moves, how large the pattern is and how much grain it has. The animations loop without a seam.
- **Light or dark:** the desktop app follows Windows, or choose one under **App → Appearance**. The accent color beside it is the one color in the window; it marks what is live. The phone page follows the phone.
- If the network struggles, WebRTC lowers quality on its own. **If Wi-Fi struggles** on the phone chooses whether sharpness or smoothness is kept.

## Microphone

To use your phone's mic (or a wireless mic connected to it) on the PC:

1. In the desktop app, open **Sound**. If it asks you to install VB-CABLE, do that once.
2. Tap **Mic** on the phone.
3. In your video app, choose **CABLE Output** as the microphone. That is the name Windows gives your phone's mic.

The Sound tab walks through the same steps, shows a level bar while it hears you, and names the mic the phone is using when the phone's browser reports it. **More options** there can send the sound somewhere else or delay it.

**Using a mic plugged into the PC instead?** Phone video arrives a little later than that mic. Turn on **Delay it to match the video**, pick your microphone, and use the suggested delay as a starting point. Then choose **CABLE Output** as the microphone in your video app.

**Why VB-CABLE?** Windows has no built-in way for an app to create a microphone, so the sound goes through a virtual audio cable: the app plays into one end, and other apps listen to the other end. [VB-CABLE](https://vb-cable.com) by VB-Audio comes with the app, either from the installer or from the **Sound** tab later. Windows may need a restart before the cable shows up. Removing Phone Cam Stream leaves VB-CABLE installed; it has its own entry in Windows' list of apps.

For a walkthrough with an iPhone, or to connect over a cable, see [Use an iPhone as a webcam on Windows](docs/iphone-webcam-windows.md).

## See the call on your phone

1. Open your call, then choose its window in the desktop app's **Call** tab. It shows up on the phone, against the edge where the front camera is.
2. On the phone, tap **Flip** to use the front camera, and stand it upright at eye level.
3. Turn on **Fill the frame** in the **Picture** tab, so the upright picture has no black bars.

The controls on the phone clear away after a few seconds; tap the call to bring them back. Pinch the call to zoom in and drag it to put a face right by the lens, or tap **Fill** for a quick crop. Your own small picture can be dragged out of the way. The call window can sit behind other windows, but it freezes when minimized. Its picture goes straight to your phone like the camera's does, and its sound stays on the PC.

## Show something

Tap **Show** on the phone, or **Show something** in the desktop app. The phone switches to its back camera and takes over the picture; tap again to go back. If a webcam is your main camera, you stay in the corner meanwhile. Blur, backdrops and colors step aside, so the thing you show looks as it is. **Call → Straighten** evens out a desk seen at an angle.

## Cover, presets and shortcuts

**Cover camera** sends a "Be right back" card until you uncover it. It hides the picture only: your microphone stays on. If the video drops out for a moment, others keep seeing the last picture for 15 seconds before a card replaces it.

Presets, in the **Picture** tab, save the camera, framing, background and colors together.

| Shortcut | What it does |
| --- | --- |
| `Ctrl+Alt+Shift+C` | Cover or uncover the camera |
| `Ctrl+Alt+Shift+S` | Show something, or stop |
| `Ctrl+Alt+Shift+1` to `9` | Use a preset |

They work from any app, and can be turned off in the **App** tab.

## How it works

```
phone browser ◄─WebRTC (direct, over Wi-Fi)─► desktop app ──named pipe──► virtual camera ──► Zoom, OBS, ...
      │                                            │
      └──────────── pairing server (WebSocket) ────┘   only exchanges connection details
```

| Folder | What it is |
| --- | --- |
| `web/` | The phone page. Plain HTML, CSS and JavaScript, no build step. |
| `server/` | Node server that serves `web/` and relays pairing messages. |
| `desktop/` | Electron app: receives the stream, applies zoom and effects, feeds the camera, handles audio, sends the call window to the phone. |
| `vcam/` | C++ Media Foundation virtual camera (`PhoneCamSource.dll`) and the helper that registers it for the session. |
| `desktop/vendor/vbcable/` | VB-Audio's VB-CABLE package, as published (pack 46). Not our code. |
| `tools/` | A simulated phone for development. |

## Run your own pairing server

The desktop app defaults to the public server at `https://cam.eravue.com`. To host your own:

```
docker compose up -d --build
```

This listens on `127.0.0.1:8787`. Put it behind HTTPS (phones only allow camera access on HTTPS pages); `deploy/nginx.conf` is a starting point. Then set the address in the desktop app under **App → Advanced → Pairing server**.

Environment variables: `PORT`, `HOST`, `MAX_ROOMS`, and `ICE_SERVERS` (JSON array of WebRTC ICE servers, for example to add a TURN relay for use across networks).

## Build from source

You need Node.js 20 or newer and Visual Studio 2022 with the **Desktop development with C++** workload.

```
# virtual camera
powershell -ExecutionPolicy Bypass -File vcam\build.ps1
regsvr32 vcam\out\PhoneCamSource.dll        # from an administrator prompt, once

# pairing server and phone page on http://localhost:8787
cd server && npm install && npm start

# desktop app, pointed at the local server
cd desktop && npm install
set PCS_SERVER=http://localhost:8787 && npm start

# installer
npm run dist
```

Keep the repository somewhere all users can read (not under your user profile) while developing: the Windows camera service loads the DLL under a service account.

To test without a phone, `npx electron ../tools/fake-phone.js "<pairing link>"` from `desktop/` opens the phone page with a synthetic camera, and `node vcam/test/pattern.js` feeds a test pattern straight into the camera. The synthetic camera can zoom like a phone's; set `FAKE_ZOOM=0` to try the desktop app's own digital zoom instead.

## What it connects to

The pairing server, Google's and Cloudflare's STUN servers (which tell the phone and PC their own addresses), and GitHub, once a day, for new versions of the app. The last one can be turned off with **Get updates** in the **App** tab.

## Troubleshooting

- **The camera is missing from the list:** the desktop app must be running. It keeps running in the tray when you close the window.
- **Black picture or the "waiting" card:** the phone is not connected. Check that the page is open and in the foreground.
- **Stuck on "Connecting":** the phone and PC cannot reach each other directly. Put them on the same Wi-Fi, and turn off VPNs or "client isolation" on the router.
- **Choppy video:** lower the resolution or frame rate, or move closer to the router. 5 GHz Wi-Fi helps a lot.

## Credits

The virtual camera follows the approach shown in [VCamSample](https://github.com/smourier/VCamSample) by Simon Mourier (MIT).

The installer includes [VB-CABLE](https://vb-cable.com) by VB-Audio, unmodified, in `desktop/vendor/vbcable`. VB-CABLE is donationware, all participations are welcome. It is not covered by this project's license: see VB-Audio's [licensing page](https://vb-audio.com/Services/licensing.htm), which asks companies and institutions that deploy it to buy licenses. For an unattended install that includes it, run the installer with `/S /cable`.

Background blur uses [MediaPipe](https://github.com/google-ai-edge/mediapipe) Image Segmenter and its selfie segmentation model, both by Google (Apache 2.0). It is pinned to version 0.10.21 on purpose: later releases report usage metrics to Google.

## License

[MIT](LICENSE)
