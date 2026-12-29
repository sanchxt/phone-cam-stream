# Use an iPhone as a webcam on Windows, free

Windows 11 can use an Android phone as a webcam by itself, but not an iPhone. This sets one up in a few minutes, with no app on the phone, no watermark and no resolution limit. The same steps work for Android.

## Set it up

1. On the PC, install [Phone Cam Stream](https://github.com/sanchxt/phone-cam-stream/releases/latest). It needs Windows 11. The installer is not signed yet, so Windows asks you to confirm: **More info**, then **Run anyway**.
2. Open it. It shows a QR code.
3. Put the iPhone on the same Wi-Fi as the PC, scan the code with its Camera app and open the link in Safari.
4. Tap **Start camera** and allow the camera and motion.
5. In Zoom, Teams, Meet, Discord or OBS, choose **Phone Cam Stream** as the camera.

To get back to it quickly, use **Share → Add to Home Screen** in Safari once you are connected. If you make a new code in the desktop app later, add it again.

## Look people in the eye

Webcams sit above the screen, so looking at someone's face means looking away from the camera. Put the call on the phone instead:

1. Tap **Flip** on the phone to use its front camera, and stand the phone upright at eye level.
2. In the desktop app, open **Call**, click **Choose a window** and pick your call.
3. On the phone, pinch the call to zoom in on a face and drag it up under the lens.
4. In the desktop app, turn on **Fill the frame** under **Picture**, so your upright picture has no black bars.

## Use a cable instead of Wi-Fi

A cable helps when Wi-Fi is busy, or blocks devices from reaching each other as guest and office networks often do. The phone shares its connection with the PC, which puts both on one small network of their own.

- **iPhone:** install Apple Devices or iTunes on the PC for the driver, plug the phone in, tap **Trust**, then turn on **Settings → Personal Hotspot**. Your plan has to include the hotspot.
- **Android:** plug the phone in and turn on **USB tethering** in the hotspot settings.

The iPhone way does not work for everyone: while it is a hotspot, Safari may only offer its mobile data address, and then the video cannot reach the PC. If it stays on "Connecting", go back to a shared Wi-Fi.

Then open the page on the phone as usual. The video stays on the cable, but the PC may use the phone's mobile data for everything else, your call included.

## If something is wrong

- **It stays on "Connecting":** the two cannot reach each other. Turn off any VPN, leave guest Wi-Fi, or use a cable.
- **The video stops when you switch apps:** iPhones stop the camera when Safari is not in front. Keep the page open; it keeps the screen on.
- **The phone gets warm:** use 1080p at 30 fps, take off a thick case and keep it plugged in.

More in the [README](../README.md#troubleshooting).
