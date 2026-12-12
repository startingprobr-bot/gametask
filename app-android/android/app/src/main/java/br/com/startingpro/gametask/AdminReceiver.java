package br.com.startingpro.gametask;

import android.app.admin.DeviceAdminReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * "Administrador do dispositivo": enquanto ativo, o Android não deixa desinstalar o GameTask.
 * Para desinstalar é preciso desativar em Configurações (que o bloqueio de apps já protege com o PIN).
 * Não usa nenhum poder de administrador: nada é apagado, travado ou lido.
 */
public class AdminReceiver extends DeviceAdminReceiver {
    @Override
    public void onDisabled(Context c, Intent i) { alert(c, "off"); }

    @Override
    public CharSequence onDisableRequested(Context c, Intent i) {
        alert(c, "try");
        return "Sem isso, o GameTask pode ser desinstalado e o bloqueio de jogos e vídeos para de funcionar.";
    }

    /** avisa os pais na hora (a desinstalação só é possível depois de desativar isto) */
    private void alert(Context c, String kind) {
        final long kid = BlockStore.kid(c);
        if (kid <= 0) return;
        final PendingResult pr = goAsync();
        new Thread(() -> {
            java.net.HttpURLConnection h = null;
            try {
                String cookie = android.webkit.CookieManager.getInstance().getCookie(BlockService.BASE);
                if (cookie == null || cookie.isEmpty()) return;
                h = (java.net.HttpURLConnection) new java.net.URL(BlockService.BASE + "/api/kids/" + kid + "/alert").openConnection();
                h.setConnectTimeout(8000); h.setReadTimeout(8000); h.setDoOutput(true); h.setRequestMethod("POST");
                h.setRequestProperty("Cookie", cookie); h.setRequestProperty("Content-Type", "application/json");
                try (java.io.OutputStream o = h.getOutputStream()) { o.write(("{\"kind\":\"" + kind + "\"}").getBytes("UTF-8")); }
                android.util.Log.i("GtBlock", "aviso " + kind + ": " + h.getResponseCode());
            } catch (Exception e) { android.util.Log.w("GtBlock", "aviso " + kind, e);
            } finally { if (h != null) h.disconnect(); pr.finish(); }
        }).start();
    }

    static boolean on(Context c) {
        android.app.admin.DevicePolicyManager dpm = (android.app.admin.DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
        return dpm != null && dpm.isAdminActive(new android.content.ComponentName(c, AdminReceiver.class));
    }
}
