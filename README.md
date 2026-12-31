# Sound Observatory

A pocket spectrogram for Android. It shows what a microphone hears on a log-frequency waterfall, lets you drop band-pass, notch, high-pass and low-pass filters onto the spectrogram as draggable calipers, and plays the filtered sound live. A single-sideband frequency shifter can then move that band down into easy hearing range (for example, bring a 19 kHz whine down to 1 kHz), and you can record either the processed sound or the raw input as WAV.

## Install

1. On your phone, open this repository's **Releases** page and download the newest `SoundObservatory-1.0.N.apk`.
2. Open the downloaded file. If Android asks, allow installs from your browser or file manager.
3. Launch **Sound Observatory**, tap **Start** and allow the microphone.

Once the signing secrets are set (see [Signing](#signing)), every build uses the same key, so a newer APK installs over an older one and keeps your settings.

## Using it

| Where | What it does |
| --- | --- |
| Spectrogram | Pinch to zoom frequency, drag empty space to pan. Drag a filter's grip to move one edge, or the diamond between two lines to move the whole band. |
| **Listen** | Sends the filtered and shifted audio to your headphones. Use headphones: the phone speaker next to the mic will howl. |
| **● Rec** | Records what you hear, or the raw input (choose in the Record tab). Save to *Music/Sound Observatory* or share. |
| **Freeze** | Holds the picture still so you can place a fine notch. |
| **View: In/Out** | Shows the raw input or the processed output on the spectrogram. |
| Shift tab | Linear frequency shift in Hz. *Land the selected band* computes the shift that drops a band-pass filter's lower edge at a frequency you choose. |
| Source tab | Pick an input, open an audio file instead of the mic, set gains, and see which microphones Android detects. |
| Display tab | FFT size (frequency detail vs. time detail), color floor and ceiling, smoothing, scroll speed. |

**Shift, don't stretch.** The shifter moves every component by the same number of hertz, it does not change pitch ratios. Anything below the shift amount crosses 0 Hz and folds back as noise, so band-pass first, then shift.

**Range.** Phones capture at 48 kHz, so 24 kHz is the ceiling, and many built-in mics roll off around 20 kHz. True ultrasound (bat calls) needs a dedicated ultrasonic USB microphone.

**Bluetooth.** Using a Bluetooth headset's microphone forces it into call mode, which limits both directions to roughly 16 kHz. Pair a wired or USB-C mic with Bluetooth earbuds, or a Bluetooth mic with wired headphones.

**Choppy audio.** Dark horizontal stripes across the whole spectrogram mean audio is missing at the source, and the readout counts them as dropouts. In the Source tab, keep *Audio buffer* on **Stable** (the default) and leave *Keep Bluetooth earbuds in music mode* on. The Source tab also shows which microphone, input type and sample rate Android is actually using, and whether the phone has slipped into call mode. Short gaps are patched automatically so they don't click.

**Screen.** The screen stays on while a source is running. Android stops apps from using the microphone in the background, so keep the app open while you observe. Back sends the app to the background without discarding unsaved takes.

## How it's built

The app is a thin native shell (`app/src/main/java`) around a web audio app (`app/src/main/assets/www`):

- `www/index.html`, `www/css/app.css`, `www/js/app.js`: the interface, spectrogram drawing and audio graph (Web Audio API).
- `www/js/dsp-worklet.js`: the audio-thread code: a Hilbert-transform single-sideband shifter and the recording tap.
- `MainActivity.java`: serves the web files from a private `https://appassets.androidplatform.net` origin (needed for microphone and AudioWorklet access), grants the microphone permission, and opens the file picker.
- `NativeBridge.java`: saving and sharing recordings, keeping the screen on, and listing audio inputs.

The `www` folder also runs on its own in Chrome from `https://` or `localhost`, which is handy for working on the interface on a computer.

## Building

GitHub Actions (`.github/workflows/build-apk.yml`) builds a release APK on every push to `main` and publishes it as a GitHub release. You can also run it by hand from the Actions tab.

To build locally you need JDK 17 and the Android SDK (Android Studio installs both):

```sh
./gradlew assembleRelease
# APK: app/build/outputs/apk/release/app-release.apk
```

### Signing

No signing key is stored in this repository. The workflow reads one from four repository secrets (Settings › Secrets and variables › Actions):

| Secret | Value |
| --- | --- |
| `SIGNING_KEYSTORE_BASE64` | the keystore file, base64-encoded (`base64 -w0 my.jks`) |
| `SIGNING_STORE_PASSWORD` | keystore password |
| `SIGNING_KEY_ALIAS` | key alias |
| `SIGNING_KEY_PASSWORD` | key password |

With the secrets set, every build is signed with the same key and installs over the previous one. Without them, the workflow signs with a one-off key and the release notes say so; that APK installs fine, but you have to uninstall the earlier build first. To make your own key:

```sh
keytool -genkeypair -keystore my.jks -alias mykey -keyalg RSA -keysize 2048 -validity 10000
```

Local builds without these variables are signed with your Android debug key.
