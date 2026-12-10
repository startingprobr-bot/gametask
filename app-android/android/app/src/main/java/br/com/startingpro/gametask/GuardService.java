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

    /** a Acessibilidade do GameTask está ligada */
    static boolean on(android.content.Context c) {
        String s = android.provider.Settings.Secure.getString(c.getContentResolver(), android.provider.Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        return s != null && s.contains(c.getPackageName() + "/");
    }
}
