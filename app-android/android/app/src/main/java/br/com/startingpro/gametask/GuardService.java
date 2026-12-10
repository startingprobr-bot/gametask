package br.com.startingpro.gametask;

import android.accessibilityservice.AccessibilityService;
import android.content.Intent;
import android.view.accessibility.AccessibilityEvent;

/**
 * Segundo vigia do bloqueio, pela Acessibilidade. Não aparece em "Apps ativos", então o "Parar" de lá não o desliga;
 * se o Android matar o app, ele mesmo religa este serviço. A cada troca de tela vê qual app abriu e bloqueia na hora,
 * e de passagem religa o vigia principal (avisos falados e conversa com o servidor).
 */
public class GuardService extends AccessibilityService {
    private long lastShown = 0, lastSync = 0;

    @Override protected void onServiceConnected() { lastSync = System.currentTimeMillis(); BlockService.sync(this); }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent e) {
        if (e.getEventType() != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED || e.getPackageName() == null) return;
        long now = System.currentTimeMillis();
        if (now - lastSync > 30000) { lastSync = now; BlockService.sync(this); }
        String pkg = e.getPackageName().toString();
        String g = BlockStore.blockedGroup(this, pkg);
        if (g == null || now - lastShown < 1500) return;
        lastShown = now;
        Intent b = new Intent(this, BlockActivity.class).putExtra("group", g).putExtra("pkg", pkg)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NO_ANIMATION);
        try { startActivity(b); } catch (Exception ignored) { }
    }

    @Override public void onInterrupt() { }

    /**
     * O "Parar" dos apps ativos deixa este vigia como "não está funcionando" e o Android não o religa sozinho.
     * Com a permissão WRITE_SECURE_SETTINGS (dada uma vez pelo cabo: adb shell pm grant ... WRITE_SECURE_SETTINGS)
     * o próprio app faz o "desligar e ligar" que o responsável faria na mão.
     */
    static void revive(android.content.Context c) {
        if (c.checkSelfPermission("android.permission.WRITE_SECURE_SETTINGS") != android.content.pm.PackageManager.PERMISSION_GRANTED) return;
        if (!BlockStore.enabled(c)) return;
        android.view.accessibility.AccessibilityManager am = (android.view.accessibility.AccessibilityManager) c.getSystemService(ACCESSIBILITY_SERVICE);
        for (android.accessibilityservice.AccessibilityServiceInfo i : am.getEnabledAccessibilityServiceList(android.accessibilityservice.AccessibilityServiceInfo.FEEDBACK_ALL_MASK))
            if (c.getPackageName().equals(i.getResolveInfo().serviceInfo.packageName)) return; // ligado e funcionando
        final android.content.ContentResolver r = c.getContentResolver();
        final String key = android.provider.Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES;
        final String me = c.getPackageName() + "/" + GuardService.class.getName();
        StringBuilder rest = new StringBuilder();
        String cur = android.provider.Settings.Secure.getString(r, key);
        if (cur != null) for (String x : cur.split(":")) if (!x.isEmpty() && !x.startsWith(c.getPackageName() + "/")) rest.append(rest.length() > 0 ? ":" : "").append(x);
        final String others = rest.toString();
        try {
            android.provider.Settings.Secure.putString(r, key, others);
            new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
                android.provider.Settings.Secure.putString(r, key, others.isEmpty() ? me : others + ":" + me);
                android.provider.Settings.Secure.putString(r, android.provider.Settings.Secure.ACCESSIBILITY_ENABLED, "1");
            }, 800);
            android.util.Log.i("GtBlock", "religando a Acessibilidade");
        } catch (Exception e) { android.util.Log.w("GtBlock", "revive", e); }
    }

    /** a Acessibilidade do GameTask está ligada */
    static boolean on(android.content.Context c) {
        String s = android.provider.Settings.Secure.getString(c.getContentResolver(), android.provider.Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        return s != null && s.contains(c.getPackageName() + "/");
    }
}
