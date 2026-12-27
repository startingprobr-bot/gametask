package br.com.startingpro.gametask;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;

/**
 * "Ver agora" dos pais. O vigia da Acessibilidade tira o print da tela sem aparecer; depois esta tela invisível abre
 * por um instante só para usar a câmera da frente (o Android não deixa usar a câmera em segundo plano), tira uma foto
 * e fecha. As duas imagens vão para o servidor como JPEG em base64 (o servidor só aceita do próprio filho logado).
 */
public class SnapActivity extends Activity {
    private static long last = 0;
    @SuppressWarnings("deprecation") private android.hardware.Camera cam;
    private final Handler h = new Handler(Looper.getMainLooper());

    /** chamado pelo vigia principal quando o servidor avisa de um pedido novo */
    static void start(Context c, long kid, long id) {
        if (id == last) return;
        last = id;
        GuardService.shot(c, kid, id); // print primeiro, antes desta tela abrir
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            try {
                c.startActivity(new Intent(c, SnapActivity.class).putExtra("kid", kid).putExtra("id", id)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_ANIMATION | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS));
            } catch (Exception e) { android.util.Log.w("GtSnap", "nao abriu a camera", e); }
        }, 1500);
    }

    @Override @SuppressWarnings("deprecation")
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        final long kid = getIntent().getLongExtra("kid", 0), id = getIntent().getLongExtra("id", 0);
        h.postDelayed(this::finish, 6000); // não fica aberta se a câmera travar
        try {
            int front = -1; android.hardware.Camera.CameraInfo info = new android.hardware.Camera.CameraInfo();
            for (int i = 0; i < android.hardware.Camera.getNumberOfCameras(); i++) {
                android.hardware.Camera.getCameraInfo(i, info);
                if (info.facing == android.hardware.Camera.CameraInfo.CAMERA_FACING_FRONT) { front = i; break; }
            }
            if (front < 0) { finish(); return; }
            // quanto girar a foto para ficar em pé: sensor da câmera da frente + quanto a tela está girada
            int disp = ((android.view.WindowManager) getSystemService(WINDOW_SERVICE)).getDefaultDisplay().getRotation() * 90;
            final int rot = (info.orientation + disp) % 360;
            cam = android.hardware.Camera.open(front);
            cam.setPreviewTexture(new android.graphics.SurfaceTexture(10));
            cam.startPreview();
            h.postDelayed(() -> { // espera a câmera ajustar a luz
                try {
                    cam.takePicture(null, null, (data, c) -> {
                        release();
                        byte[] jpg = fix(data, rot);
                        if (jpg != null) upload(getApplicationContext(), kid, id, "face", jpg);
                        finish();
                    });
                } catch (Exception e) { release(); finish(); }
            }, 900);
        } catch (Exception e) { android.util.Log.w("GtSnap", "camera", e); release(); finish(); }
    }

    @SuppressWarnings("deprecation")
    private void release() { if (cam != null) { try { cam.stopPreview(); cam.release(); } catch (Exception ignored) { } cam = null; } }

    @Override protected void onDestroy() { release(); h.removeCallbacksAndMessages(null); super.onDestroy(); }

    /** gira a foto em pé, espelha como um espelho e reduz para no máximo 900 px */
    private static byte[] fix(byte[] data, int rot) {
        try {
            Bitmap bm = BitmapFactory.decodeByteArray(data, 0, data.length);
            Matrix m = new Matrix(); m.postRotate(rot); m.postScale(-1, 1);
            float k = Math.min(1f, 900f / Math.max(bm.getWidth(), bm.getHeight())); m.postScale(k, k);
            return jpeg(Bitmap.createBitmap(bm, 0, 0, bm.getWidth(), bm.getHeight(), m, true));
        } catch (Exception e) { return null; }
    }

    static byte[] jpeg(Bitmap bm) {
        java.io.ByteArrayOutputStream o = new java.io.ByteArrayOutputStream();
        bm.compress(Bitmap.CompressFormat.JPEG, 65, o);
        return o.toByteArray();
    }

    /** envia a imagem com o login do próprio app (cookie do WebView) */
    static void upload(Context c, long kid, long id, String k, byte[] jpg) {
        new Thread(() -> {
            java.net.HttpURLConnection x = null;
            try {
                String cookie = android.webkit.CookieManager.getInstance().getCookie(BlockService.BASE);
                if (cookie == null) return;
                x = (java.net.HttpURLConnection) new java.net.URL(BlockService.BASE + "/api/kids/" + kid + "/snap/" + id + "?k=" + k).openConnection();
                x.setDoOutput(true); x.setRequestMethod("POST"); x.setConnectTimeout(8000); x.setReadTimeout(15000);
                x.setRequestProperty("Cookie", cookie); x.setRequestProperty("Content-Type", "text/plain");
                try (java.io.OutputStream os = x.getOutputStream()) { os.write(android.util.Base64.encode(jpg, android.util.Base64.NO_WRAP)); }
                android.util.Log.i("GtSnap", k + " enviado: " + x.getResponseCode());
            } catch (Exception e) { android.util.Log.w("GtSnap", "upload " + k, e);
            } finally { if (x != null) x.disconnect(); }
        }).start();
    }
}
