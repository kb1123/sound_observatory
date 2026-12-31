package io.github.kb1123.soundobservatory;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.AudioRecordingConfiguration;
import android.media.MediaRecorder;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.HashMap;
import java.util.Map;

/**
 * Methods the page calls as window.AndroidBridge.*. They run on a WebView background thread.
 *
 * Recordings arrive as base64 chunks (the bridge only carries strings), are assembled in the
 * app cache, and can then be copied to Music/Sound Observatory or handed to the share sheet.
 */
public class NativeBridge {
    private static final String TAG = "SoundObservatory";
    private static final String MUSIC_DIR = Environment.DIRECTORY_MUSIC + "/Sound Observatory";

    private final Activity activity;
    private final Map<String, OutputStream> open = new HashMap<>();

    NativeBridge(Activity activity) {
        this.activity = activity;
    }

    private File recordingsDir() {
        File d = new File(activity.getCacheDir(), "recordings");
        if (!d.isDirectory() && !d.mkdirs()) Log.w(TAG, "Could not create " + d);
        return d;
    }

    /** Only plain file names are accepted, so a page can never write outside the cache folder. */
    private static String safeName(String name) {
        if (name == null || !name.matches("[A-Za-z0-9._-]{1,120}") || name.startsWith(".")) {
            throw new IllegalArgumentException("Bad file name");
        }
        return name;
    }

    @JavascriptInterface
    public synchronized boolean beginFile(String name) {
        try {
            String n = safeName(name);
            closeQuietly(open.remove(n));
            open.put(n, new FileOutputStream(new File(recordingsDir(), n)));
            return true;
        } catch (Exception e) {
            Log.e(TAG, "beginFile", e);
            return false;
        }
    }

    @JavascriptInterface
    public synchronized boolean appendBase64(String name, String b64) {
        try {
            OutputStream out = open.get(safeName(name));
            if (out == null) return false;
            out.write(Base64.decode(b64, Base64.DEFAULT));
            return true;
        } catch (Exception e) {
            Log.e(TAG, "appendBase64", e);
            return false;
        }
    }

    @JavascriptInterface
    public synchronized boolean endFile(String name) {
        try {
            OutputStream out = open.remove(safeName(name));
            if (out == null) return false;
            out.close();
            return true;
        } catch (Exception e) {
            Log.e(TAG, "endFile", e);
            return false;
        }
    }

    @JavascriptInterface
    public synchronized void discard(String name) {
        try {
            String n = safeName(name);
            closeQuietly(open.remove(n));
            File f = new File(recordingsDir(), n);
            if (f.exists() && !f.delete()) Log.w(TAG, "Could not delete " + f);
        } catch (Exception e) {
            Log.e(TAG, "discard", e);
        }
    }

    /** Copies a finished recording into the shared Music/Sound Observatory folder. */
    @JavascriptInterface
    public String saveToMusic(String name) {
        try {
            File src = new File(recordingsDir(), safeName(name));
            if (!src.isFile()) return "Recording not found";
            ContentResolver cr = activity.getContentResolver();
            ContentValues v = new ContentValues();
            v.put(MediaStore.Audio.Media.DISPLAY_NAME, src.getName());
            v.put(MediaStore.Audio.Media.MIME_TYPE, "audio/x-wav");
            v.put(MediaStore.Audio.Media.RELATIVE_PATH, MUSIC_DIR);
            v.put(MediaStore.Audio.Media.IS_PENDING, 1);
            Uri collection = MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            Uri item = cr.insert(collection, v);
            if (item == null) return "Android refused to create the file";
            try (InputStream in = new FileInputStream(src);
                 OutputStream out = cr.openOutputStream(item)) {
                if (out == null) return "Could not open the destination";
                copy(in, out);
            }
            v.clear();
            v.put(MediaStore.Audio.Media.IS_PENDING, 0);
            cr.update(item, v, null, null);
            return "ok";
        } catch (Exception e) {
            Log.e(TAG, "saveToMusic", e);
            return "Save failed: " + e.getMessage();
        }
    }

    /** Opens the Android share sheet for a finished recording. */
    @JavascriptInterface
    public void share(String name) {
        try {
            File src = new File(recordingsDir(), safeName(name));
            if (!src.isFile()) return;
            Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".files", src);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("audio/wav");
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, "Share recording");
            activity.runOnUiThread(() -> activity.startActivity(chooser));
        } catch (Exception e) {
            Log.e(TAG, "share", e);
        }
    }

    /** Keeps the screen on while a source is running, so Android doesn't cut the microphone. */
    @JavascriptInterface
    public void keepAwake(boolean on) {
        activity.runOnUiThread(() -> {
            if (on) activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        });
    }

    /** Lists the audio inputs Android reports, so you can confirm an external mic is detected. */
    @JavascriptInterface
    public String deviceInfo() {
        try {
            AudioManager am = (AudioManager) activity.getSystemService(Context.AUDIO_SERVICE);
            JSONArray inputs = new JSONArray();
            for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                String product = d.getProductName() == null ? "" : d.getProductName().toString();
                int[] rates = d.getSampleRates();
                int max = 0;
                for (int r : rates) max = Math.max(max, r);
                String rate = max > 0 ? " · up to " + (max / 1000) + " kHz" : "";
                inputs.put(typeName(d.getType()) + (product.isEmpty() ? "" : " (" + product + ")") + rate);
            }
            JSONObject o = new JSONObject();
            o.put("inputs", inputs);
            String sr = am.getProperty(AudioManager.PROPERTY_OUTPUT_SAMPLE_RATE);
            o.put("outputRate", sr == null ? 0 : Integer.parseInt(sr));
            o.put("android", Build.VERSION.RELEASE);
            o.put("model", Build.MANUFACTURER + " " + Build.MODEL);
            return o.toString();
        } catch (Exception e) {
            Log.e(TAG, "deviceInfo", e);
            return "{\"inputs\":[],\"outputRate\":0,\"android\":\"\",\"model\":\"\"}";
        }
    }

    /**
     * Opening the mic can leave the system in call mode (MODE_IN_COMMUNICATION), which moves
     * Bluetooth earbuds from high-quality A2DP to the narrow, glitch-prone headset link. Put the
     * phone back in normal media mode and release any call routing.
     */
    @JavascriptInterface
    public void keepMediaMode() {
        activity.runOnUiThread(() -> {
            try {
                AudioManager am = (AudioManager) activity.getSystemService(Context.AUDIO_SERVICE);
                if (am.getMode() != AudioManager.MODE_NORMAL) am.setMode(AudioManager.MODE_NORMAL);
                if (Build.VERSION.SDK_INT >= 31) {
                    if (am.getCommunicationDevice() != null) am.clearCommunicationDevice();
                } else if (am.isBluetoothScoOn()) {
                    am.stopBluetoothSco();
                    am.setBluetoothScoOn(false);
                }
            } catch (Exception e) {
                Log.e(TAG, "keepMediaMode", e);
            }
        });
    }

    /** What Android is really doing: audio mode, call routing, and this app's active recordings. */
    @JavascriptInterface
    public String audioStatus() {
        JSONObject o = new JSONObject();
        try {
            AudioManager am = (AudioManager) activity.getSystemService(Context.AUDIO_SERVICE);
            o.put("mode", modeName(am.getMode()));
            String comm = "";
            if (Build.VERSION.SDK_INT >= 31) {
                AudioDeviceInfo cd = am.getCommunicationDevice();
                if (cd != null && cd.getType() != AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) comm = typeName(cd.getType());
            } else if (am.isBluetoothScoOn()) {
                comm = "Bluetooth headset link";
            }
            o.put("comm", comm);
            JSONArray recs = new JSONArray();
            for (AudioRecordingConfiguration c : am.getActiveRecordingConfigurations()) {
                JSONObject r = new JSONObject();
                AudioDeviceInfo d = c.getAudioDevice();
                String product = d == null || d.getProductName() == null ? "" : d.getProductName().toString();
                r.put("device", d == null ? "unknown input" : typeName(d.getType()) + (product.isEmpty() ? "" : " (" + product + ")"));
                r.put("source", sourceName(c.getClientAudioSource()));
                r.put("rate", c.getFormat().getSampleRate());
                recs.put(r);
            }
            o.put("recordings", recs);
        } catch (Exception e) {
            Log.e(TAG, "audioStatus", e);
        }
        return o.toString();
    }

    private static String modeName(int m) {
        switch (m) {
            case AudioManager.MODE_NORMAL: return "normal (media)";
            case AudioManager.MODE_IN_COMMUNICATION: return "call mode";
            case AudioManager.MODE_IN_CALL: return "phone call";
            case AudioManager.MODE_RINGTONE: return "ringing";
            default: return "mode " + m;
        }
    }

    private static String sourceName(int s) {
        switch (s) {
            case MediaRecorder.AudioSource.MIC: return "plain mic";
            case MediaRecorder.AudioSource.CAMCORDER: return "camcorder mic";
            case MediaRecorder.AudioSource.VOICE_RECOGNITION: return "voice-recognition mic (light processing)";
            case MediaRecorder.AudioSource.VOICE_COMMUNICATION: return "call mic (noise suppression on)";
            case MediaRecorder.AudioSource.UNPROCESSED: return "unprocessed mic";
            case MediaRecorder.AudioSource.VOICE_PERFORMANCE: return "performance mic";
            default: return "source " + s;
        }
    }

    private static String typeName(int t) {
        switch (t) {
            case AudioDeviceInfo.TYPE_BUILTIN_MIC: return "Built-in mic";
            case AudioDeviceInfo.TYPE_WIRED_HEADSET: return "Wired headset mic";
            case AudioDeviceInfo.TYPE_USB_DEVICE: return "USB audio device";
            case AudioDeviceInfo.TYPE_USB_HEADSET: return "USB headset mic";
            case AudioDeviceInfo.TYPE_USB_ACCESSORY: return "USB accessory";
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO: return "Bluetooth headset mic (call quality)";
            case AudioDeviceInfo.TYPE_BLE_HEADSET: return "Bluetooth LE headset";
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP: return "Bluetooth earbuds (music)";
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER: return "Phone speaker";
            case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE: return "Earpiece";
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES: return "Wired headphones";
            case AudioDeviceInfo.TYPE_TELEPHONY: return "Telephony";
            case AudioDeviceInfo.TYPE_FM_TUNER: return "FM tuner";
            case AudioDeviceInfo.TYPE_REMOTE_SUBMIX: return "Remote submix";
            default: return "Input type " + t;
        }
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
    }

    private static void closeQuietly(OutputStream s) {
        if (s == null) return;
        try {
            s.close();
        } catch (IOException ignored) {
        }
    }
}
