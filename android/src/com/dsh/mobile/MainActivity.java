package com.dsh.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Intent;
import android.provider.MediaStore;
import android.net.Uri;
import android.os.Bundle;
import android.speech.RecognizerIntent;
import android.view.KeyEvent;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.util.ArrayList;

public class MainActivity extends Activity {

    private static final String DEFAULT_URL = "http://192.168.130.135:8080/";
    private static final int REQ_VOICE = 1001;
    private static final int REQ_FILE = 1002;
    private static final int REQ_CAPTURE = 1003;

    private Uri pendingCameraUri;

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        WebView.setWebContentsDebuggingEnabled(true);

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setTextZoom(100);

        web.addJavascriptInterface(new Bridge(), "DSHMobile");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (url.startsWith("http://") || url.startsWith("https://")) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception ignored) {}
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                try {
                    android.util.Log.d("DSHMobile", "onShowFileChooser captureEnabled=" + params.isCaptureEnabled() + " accept=" + java.util.Arrays.toString(params.getAcceptTypes()));
                    if (params.isCaptureEnabled()) {
                        String name = "DSH_" + System.currentTimeMillis() + ".jpg";
                        ContentValues values = new ContentValues();
                        values.put(MediaStore.Images.Media.DISPLAY_NAME, name);
                        values.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
                        values.put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/DSH");
                        Uri uri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                        android.util.Log.d("DSHMobile", "insert uri=" + uri);
                        if (uri != null) {
                            pendingCameraUri = uri;
                            final Intent cam = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                            cam.putExtra(MediaStore.EXTRA_OUTPUT, uri);
                            cam.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                            view.postDelayed(new Runnable() {
                                @Override public void run() {
                                    try {
                                        startActivityForResult(cam, REQ_CAPTURE);
                                    } catch (Exception ex) {
                                        android.util.Log.e("DSHMobile", "camera launch failed", ex);
                                    }
                                }
                            }, 120);
                            return true;
                        }
                    }
                    Intent intent = params.createIntent();
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    startActivityForResult(Intent.createChooser(intent, "选择文件"), REQ_FILE);
                    return true;
                } catch (Exception e) {
                    android.util.Log.e("DSHMobile", "file chooser failed", e);
                    fileCallback = null;
                    return false;
                }
            }
        });

        web.setOnApplyWindowInsetsListener(new android.view.View.OnApplyWindowInsetsListener() {
            @Override
            public android.view.WindowInsets onApplyWindowInsets(android.view.View v, android.view.WindowInsets insets) {
                int top = insets.getSystemWindowInsetTop();
                v.setPadding(0, top, 0, 0);
                return insets;
            }
        });

        setContentView(web, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        String url = getIntent() != null ? getIntent().getStringExtra("url") : null;
        web.loadUrl(url == null || url.isEmpty() ? DEFAULT_URL : url);
    }

    public class Bridge {
        @JavascriptInterface
        public void startVoice() {
            runOnUiThread(new Runnable() {
                @Override public void run() { startVoiceRecognition(); }
            });
        }

        @JavascriptInterface
        public void toast(final String msg) {
            runOnUiThread(new Runnable() {
                @Override public void run() { Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show(); }
            });
        }

        @JavascriptInterface
        public String getVersion() { return "1.0"; }
    }

    private void startVoiceRecognition() {
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "zh-CN");
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, "zh-CN");
        intent.putExtra(RecognizerIntent.EXTRA_PROMPT, "说完自动上屏");
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        try {
            startActivityForResult(intent, REQ_VOICE);
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "本机没有语音服务，改用键盘麦克风", Toast.LENGTH_SHORT).show();
            web.evaluateJavascript("window.__DSHM_FOCUS__ && window.__DSHM_FOCUS__()", null);
        } catch (Exception e) {
            web.evaluateJavascript("window.__DSHM_FOCUS__ && window.__DSHM_FOCUS__()", null);
        }
    }

    private static String jsEscape(String t) {
        StringBuilder sb = new StringBuilder();
        for (char c : t.toCharArray()) {
            switch (c) {
                case '\\': sb.append("\\\\"); break;
                case '\'': sb.append("\\'"); break;
                case '\n': sb.append(' '); break;
                case '\r': break;
                default: sb.append(c);
            }
        }
        return sb.toString();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_VOICE) {
            if (resultCode == RESULT_OK && data != null) {
                ArrayList<String> r = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
                if (r != null && !r.isEmpty()) {
                    String text = jsEscape(r.get(0));
                    web.evaluateJavascript(
                            "window.__DSHM_INSERT__ ? window.__DSHM_INSERT__('" + text + "') : null", null);
                }
            }
            return;
        }
        if (requestCode == REQ_CAPTURE) {
            if (fileCallback != null) {
                Uri[] out = null;
                if (resultCode == RESULT_OK && pendingCameraUri != null) out = new Uri[]{ pendingCameraUri };
                fileCallback.onReceiveValue(out);
                fileCallback = null;
            }
            pendingCameraUri = null;
            return;
        }
        if (requestCode == REQ_FILE) {
            android.util.Log.d("DSHMobile", "onActivityResult file res=" + resultCode + " hasData=" + (data != null) + " cb=" + (fileCallback != null));
            if (fileCallback != null) {
                Uri[] out = null;
                if (resultCode == RESULT_OK && data != null) {
                    ClipData clip = data.getClipData();
                    if (clip != null && clip.getItemCount() > 0) {
                        out = new Uri[clip.getItemCount()];
                        for (int i = 0; i < clip.getItemCount(); i++) out[i] = clip.getItemAt(i).getUri();
                    } else if (data.getData() != null) {
                        out = new Uri[]{ data.getData() };
                    }
                }
                android.util.Log.d("DSHMobile", "deliver " + (out == null ? "null" : String.valueOf(out.length)));
                fileCallback.onReceiveValue(out);
                fileCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && web != null && web.canGoBack()) {
            web.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }
}