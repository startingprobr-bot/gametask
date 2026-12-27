package br.com.startingpro.gametask;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.app.usage.UsageEvents;
import android.app.usage.UsageStatsManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;

/**
 * Vigia do bloqueio de apps: a cada segundo vê qual app está na tela (Acesso ao uso)
 * e, se for um app bloqueado agora, abre a tela de bloqueio do GameTask por cima (Sobrepor a outros apps).
 */
public class BlockService extends Service {
    private static final String CH = "gt_block";
    private static final int NOTIF = 4343;
    private final Handler h = new Handler(Looper.getMainLooper());
    private String current = "";
    private long lastShown = 0, lastPoll = 0, lastRevive = 0, lastBeat = 0;
    private boolean gapChecked = false;
    private volatile boolean polling = false;
    private long warnFor = -1;
    private final java.util.Set<Integer> said = new java.util.HashSet<>();
    private boolean fineScheduled = false;
    static final String BASE = "https://gametask.startingpro.com.br";

    /** pede uma conferência imediata (aviso do Firebase: alguém pausou, começou ou bloqueou) */
    static void poll(Context c) {
        if (!BlockStore.needService(c) && BlockStore.kid(c) <= 0) return;
        try { c.startService(new Intent(c, BlockService.class).setAction("POLL")); } catch (Exception ignored) { }
    }

    static final String WATCH = "br.com.startingpro.gametask.WATCH";

    /** Alarme a cada 15 s que religa o vigia. O "Parar" dos apps ativos (Android 13+) mata o serviço;
     *  o alarme fica marcado no sistema e liga de novo. Sem bloqueio ativo, o alarme é desmarcado. */
    static void watch(Context c) {
        AlarmManager am = (AlarmManager) c.getSystemService(ALARM_SERVICE);
        PendingIntent pi = PendingIntent.getBroadcast(c, 0x6A7C, new Intent(c, AlarmReceiver.class).setAction(WATCH),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        if (!BlockStore.needService(c)) { am.cancel(pi); return; }
        long at = System.currentTimeMillis() + 15000;
        // RTC sem acordar: com a tela apagada ninguém joga, então o alarme espera o aparelho acordar e não gasta bateria
        try {
            if (AlarmScheduler.canExact(c)) am.setExactAndAllowWhileIdle(AlarmManager.RTC, at, pi);
            else am.setAndAllowWhileIdle(AlarmManager.RTC, at, pi);
        } catch (Exception ignored) { }
    }

    static void sync(Context c) {
        Intent i = new Intent(c, BlockService.class);
        watch(c);
        if (!BlockStore.needService(c)) { c.stopService(i); return; }
        try { if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i); } catch (Exception ignored) { }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && "POLL".equals(intent.getAction()) && lastPoll > 0) { lastPoll = 0; return START_STICKY; } // só adianta a próxima conferência
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm.getNotificationChannel(CH) == null) {
                NotificationChannel c = new NotificationChannel(CH, "Bloqueio de apps", NotificationManager.IMPORTANCE_MIN);
                c.setDescription("Mostra que o GameTask está cuidando do tempo de tela");
                nm.createNotificationChannel(c);
            }
        }
        PendingIntent open = PendingIntent.getActivity(this, 7, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Notification n = new NotificationCompat.Builder(this, CH).setSmallIcon(R.drawable.ic_stat_gt).setColor(0xFF2A6CF0)
            .setContentTitle("GameTask cuidando do tempo de tela").setContentText("Jogos e vídeos liberam com o tempo ganho nas missões.")
            .setOngoing(true).setPriority(NotificationCompat.PRIORITY_MIN).setContentIntent(open).build();
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIF, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        else startForeground(NOTIF, n);
        if (!screenOffOn) {
            android.content.IntentFilter f = new android.content.IntentFilter(Intent.ACTION_SCREEN_OFF);
            if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenOff, f, Context.RECEIVER_NOT_EXPORTED); else registerReceiver(screenOff, f);
            screenOffOn = true;
        }
        if (!gapChecked) { gapChecked = true; reportGap(); }
        h.removeCallbacksAndMessages(null);
        h.post(tick);
        watch(this);
        return START_STICKY;
    }

    // quando a tela bloqueia, o que o responsável tinha liberado volta a ficar bloqueado
    private final android.content.BroadcastReceiver screenOff = new android.content.BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) { BlockStore.clearUnlocked(c); }
    };
    private boolean screenOffOn = false;

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (!BlockStore.needService(BlockService.this)) { stopSelf(); return; }
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (BlockStore.enabled(BlockService.this) && pm.isInteractive()) check();
            warnings();
            if (System.currentTimeMillis() - lastBeat > 5000) { lastBeat = System.currentTimeMillis(); BlockStore.prefs(BlockService.this).edit().putLong("beat", lastBeat).putLong("beatUp", android.os.SystemClock.elapsedRealtime()).apply(); }
            if (System.currentTimeMillis() - lastRevive > 20000) { lastRevive = System.currentTimeMillis(); GuardService.revive(BlockService.this); }
            if (System.currentTimeMillis() - lastPoll > 6000) { lastPoll = System.currentTimeMillis(); askServer(); }
            h.postDelayed(this, 900);
        }
    };

    /**
     * Avisos de que o tempo de tela está acabando, falados e sem atrapalhar o jogo:
     * 5 min, 3 min, 1 min e 10 segundos; e uma batida ("tum") por segundo nos últimos 5.
     */
    private void warnings() {
        long end = BlockStore.warnEnd(this), now = System.currentTimeMillis();
        if (!BlockStore.warnOn(this) || BlockStore.mode(this).equals("silent")) { if (warnFor != -2) { h.removeCallbacksAndMessages("fine"); warnFor = -2; } return; }
        if (warnFor == -2) warnFor = -1;
        if (end != warnFor) { // outro cronômetro (ou o mesmo estendido): recomeça a contar
            h.removeCallbacksAndMessages("fine");
            warnFor = end; said.clear(); fineScheduled = false;
            if (end > now) for (int t : new int[] { 300, 180, 60, 10 }) if ((end - now) / 1000 < t) said.add(t); // já passou deste ponto
        }
        if (end <= now) return;
        long left = end - now;
        String of = BlockStore.warnTitle(this).isEmpty() ? "" : " de " + BlockStore.warnTitle(this);
        if (!said.contains(300) && left <= 300_000) { said.add(300); cue("Restam 5 minutos" + of); }
        if (!said.contains(180) && left <= 180_000) { said.add(180); cue("Restam 3 minutos" + of); }
        if (!said.contains(60) && left <= 60_000) { said.add(60); cue("Falta 1 minuto" + of); }
        if (!fineScheduled && left <= 12_000) { // reta final: marca cada aviso na hora exata
            fineScheduled = true;
            final long endF = end;
            if (!said.contains(10)) { said.add(10); at(endF - 10_000, () -> cue("Faltam apenas 10 segundos")); }
            for (int n = 5; n >= 1; n--) at(endF - n * 1000L, this::beat);
        }
    }

    /** voz (ou uma vibração longa, no modo "só vibrar") */
    private void cue(String phrase) {
        if (BlockStore.mode(this).equals("vibrate")) buzz(500); else Speaker.say(this, phrase, null);
    }

    /** o "tum" dos últimos segundos (ou uma vibração curta) */
    private void beat() {
        if (BlockStore.mode(this).equals("vibrate")) buzz(160); else Thump.play();
    }

    private void buzz(long ms) {
        try {
            android.os.Vibrator v = (android.os.Vibrator) getSystemService(VIBRATOR_SERVICE);
            if (Build.VERSION.SDK_INT >= 26) v.vibrate(android.os.VibrationEffect.createOneShot(ms, android.os.VibrationEffect.DEFAULT_AMPLITUDE)); else v.vibrate(ms);
        } catch (Exception ignored) { }
    }

    private void at(long when, Runnable r) {
        long d = when - System.currentTimeMillis();
        if (d < -300) return; // já passou
        h.postAtTime(r, "fine", android.os.SystemClock.uptimeMillis() + Math.max(0, d));
    }

    private void check() {
        // vigia recém-ligado (depois do "Parar") não sabe o que já estava aberto: olha as últimas horas, não só os últimos segundos
        String top = foreground(current.isEmpty() ? 6 * 3600000L : 10000);
        if (top != null) {
            current = top;
        }
        String g = BlockStore.blockedGroup(this, current);
        if (g == null) return;
        long now = System.currentTimeMillis();
        if (now - lastShown < 1500) return; // não reabre em cima dela mesma
        lastShown = now;
        Intent b = new Intent(this, BlockActivity.class).putExtra("group", g).putExtra("pkg", current)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NO_ANIMATION);
        android.util.Log.i("GtBlock", "bloqueando " + current);
        try { startActivity(b); } catch (Exception e) { android.util.Log.w("GtBlock", "nao abriu o bloqueio", e); }
    }

    /**
     * Pergunta ao servidor como está o tempo de tela da criança deste aparelho (usa o login do próprio app).
     * Se alguém pausou o cronômetro em outro aparelho, ou os pais bloquearam, o bloqueio volta aqui em poucos segundos,
     * mesmo com o GameTask fechado ou em segundo plano.
     */
    private void askServer() {
        final long kid = BlockStore.kid(this);
        if (kid <= 0 || polling) return;
        polling = true;
        final Context ctx = getApplicationContext();
        final String q = usingQuery();
        new Thread(() -> {
            java.net.HttpURLConnection c = null;
            try {
                String cookie = android.webkit.CookieManager.getInstance().getCookie(BASE);
                if (cookie == null || cookie.isEmpty()) return;
                c = (java.net.HttpURLConnection) new java.net.URL(BASE + "/api/kids/" + kid + "/screen" + q).openConnection();
                c.setConnectTimeout(6000); c.setReadTimeout(8000);
                c.setRequestProperty("Cookie", cookie);
                // qual aparelho é este (o mesmo token de "Aparelhos e alarmes"), para os pais verem "Esther no Tablet"
                String dev = BlockStore.prefs(ctx).getString("fcm", "");
                if (dev.isEmpty()) try {
                    dev = com.google.android.gms.tasks.Tasks.await(com.google.firebase.messaging.FirebaseMessaging.getInstance().getToken(), 5, java.util.concurrent.TimeUnit.SECONDS);
                    BlockStore.prefs(ctx).edit().putString("fcm", dev).apply();
                } catch (Exception ignored) { dev = ""; }
                if (dev != null && !dev.isEmpty()) c.setRequestProperty("x-gt-dev", dev);
                if (c.getResponseCode() != 200) return;
                java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                try (java.io.InputStream in = c.getInputStream()) { byte[] b = new byte[2048]; int n; while ((n = in.read(b)) > 0) bo.write(b, 0, n); }
                org.json.JSONObject r = new org.json.JSONObject(bo.toString("UTF-8"));
                BlockStore.setLocked(ctx, r.optBoolean("locked", false));
                long snap = r.optLong("snap", 0);
                if (snap > 0) new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> SnapActivity.start(ctx, kid, snap)); // "Ver agora" dos pais
                org.json.JSONObject map = BlockStore.map(ctx), allowed = new org.json.JSONObject();
                org.json.JSONArray run = r.optJSONArray("running");
                long now = System.currentTimeMillis();
                for (int i = 0; run != null && i < run.length(); i++) {
                    org.json.JSONObject x = run.getJSONObject(i);
                    String g = map.optString(String.valueOf(x.optInt("reward_id")), "");
                    if (!g.isEmpty()) allowed.put(g, Math.max(allowed.optLong(g, 0), now + x.optLong("secs") * 1000));
                }
                BlockStore.setAllowed(ctx, allowed.toString()); // verdade do servidor: se pausou em outro lugar, some daqui também
                long end = 0; String ttl = BlockStore.warnTitle(ctx);
                for (int i = 0; run != null && i < run.length(); i++) end = Math.max(end, now + run.getJSONObject(i).optLong("secs") * 1000);
                if (Math.abs(end - BlockStore.warnEnd(ctx)) > 2500) BlockStore.setWarn(ctx, end, end == 0 ? "" : ttl);
            } catch (Exception ignored) {
            } finally {
                if (c != null) c.disconnect();
                polling = false;
            }
        }).start();
    }

    /**
     * O vigia acabou de voltar. Se ficou fora do ar (alguém tocou em "Parar") e, nesse meio tempo, a criança usou
     * um app que estava bloqueado, conta para os pais quais apps e por quanto tempo. Reinício do aparelho não conta
     * (o relógio desde que ligou voltou a zero), e bateria ou internet sem nenhum jogo aberto não gera aviso.
     */
    private void reportGap() {
        android.content.SharedPreferences p = BlockStore.prefs(this);
        final long from = p.getLong("beat", 0), now = System.currentTimeMillis(), kid = BlockStore.kid(this);
        if (from <= 0 || kid <= 0 || !BlockStore.enabled(this) || now - from < 6000 || now - from > 86400000L
            || android.os.SystemClock.elapsedRealtime() < p.getLong("beatUp", 0)) return;
        java.util.Map<String, Long> used = new java.util.HashMap<>();
        try {
            UsageEvents ev = ((UsageStatsManager) getSystemService(USAGE_STATS_SERVICE)).queryEvents(from, now);
            UsageEvents.Event e = new UsageEvents.Event();
            String on = null; long since = 0;
            while (ev.hasNextEvent()) {
                ev.getNextEvent(e);
                int t = e.getEventType();
                if (t != UsageEvents.Event.ACTIVITY_RESUMED && t != UsageEvents.Event.ACTIVITY_PAUSED) continue;
                if (on != null) used.merge(on, e.getTimeStamp() - since, Long::sum);
                on = t == UsageEvents.Event.ACTIVITY_RESUMED && blockedAt(e.getPackageName(), e.getTimeStamp()) ? e.getPackageName() : null;
                since = e.getTimeStamp();
            }
            if (on != null) used.merge(on, now - since, Long::sum);
        } catch (Exception e) { return; }
        org.json.JSONArray apps = new org.json.JSONArray();
        long total = 0;
        android.content.pm.PackageManager pm = getPackageManager();
        for (java.util.Map.Entry<String, Long> x : used.entrySet()) {
            if (x.getValue() < 1500) continue; // piscou antes do bloqueio cobrir
            total += x.getValue();
            String name = x.getKey();
            try { name = String.valueOf(pm.getApplicationLabel(pm.getApplicationInfo(x.getKey(), 0))); } catch (Exception ignored) { }
            try { apps.put(new org.json.JSONObject().put("name", name).put("secs", x.getValue() / 1000)); } catch (Exception ignored) { }
        }
        if (total < 3000) return;
        final String body;
        try { body = new org.json.JSONObject().put("start", from).put("secs", total / 1000).put("apps", apps).toString(); } catch (Exception e) { return; }
        android.util.Log.i("GtBlock", "bloqueio ficou fora: " + body);
        new Thread(() -> {
            java.net.HttpURLConnection c = null;
            try {
                String cookie = android.webkit.CookieManager.getInstance().getCookie(BASE);
                if (cookie == null || cookie.isEmpty()) return;
                c = (java.net.HttpURLConnection) new java.net.URL(BASE + "/api/kids/" + kid + "/bypass").openConnection();
                c.setConnectTimeout(8000); c.setReadTimeout(8000); c.setDoOutput(true); c.setRequestMethod("POST");
                c.setRequestProperty("Cookie", cookie); c.setRequestProperty("Content-Type", "application/json");
                try (java.io.OutputStream o = c.getOutputStream()) { o.write(body.getBytes("UTF-8")); }
                android.util.Log.i("GtBlock", "aviso aos pais: " + c.getResponseCode());
            } catch (Exception e) { android.util.Log.w("GtBlock", "aviso aos pais", e);
            } finally { if (c != null) c.disconnect(); }
        }).start();
    }

    /** o app estava bloqueado nesse instante (pelas regras guardadas no aparelho) */
    private boolean blockedAt(String pkg, long t) {
        if (pkg == null || pkg.equals(getPackageName()) || BlockStore.isUnlocked(this, pkg)) return false;
        String g = BlockStore.groups(this).optString(pkg, "");
        if (g.isEmpty() || g.equals("free")) return false;
        return g.equals("always") || BlockStore.locked(this) || t >= BlockStore.allowed(this).optLong(g, 0);
    }

    /** "?app=Nome&g=game" do app que a criança está usando (vazio no GameTask, na tela inicial ou com a tela apagada), para o card dela */
    private String usingQuery() {
        try {
            if (!((PowerManager) getSystemService(POWER_SERVICE)).isInteractive()) return "";
            String top = foreground(10000);
            if (top != null) current = top;
            if (current.isEmpty() || current.equals(getPackageName())) return "";
            android.content.pm.PackageManager pm = getPackageManager();
            android.content.pm.ResolveInfo home = pm.resolveActivity(new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME), 0);
            if (home != null && current.equals(home.activityInfo.packageName)) return "";
            String label = String.valueOf(pm.getApplicationLabel(pm.getApplicationInfo(current, 0)));
            // app liberado pelo PIN do responsável: quem está usando é um adulto, não a criança
            return "?app=" + java.net.URLEncoder.encode(label, "UTF-8") + "&g=" + BlockStore.groups(this).optString(current, "") + (BlockStore.isUnlocked(this, current) ? "&adult=1" : "");
        } catch (Exception e) { return ""; }
    }

    /** último app que veio para a frente nos últimos segundos */
    private String foreground(long back) {
        UsageStatsManager um = (UsageStatsManager) getSystemService(USAGE_STATS_SERVICE);
        long end = System.currentTimeMillis();
        UsageEvents ev = um.queryEvents(end - back, end);
        String last = null;
        UsageEvents.Event e = new UsageEvents.Event();
        while (ev.hasNextEvent()) {
            ev.getNextEvent(e);
            if (e.getEventType() == UsageEvents.Event.ACTIVITY_RESUMED) last = e.getPackageName();
        }
        return last;
    }

    @Override public void onDestroy() {
        h.removeCallbacksAndMessages(null);
        BlockStore.prefs(this).edit().remove("beat").apply(); // parou do jeito normal (bloqueio desligado): não é burla
        if (screenOffOn) { try { unregisterReceiver(screenOff); } catch (Exception ignored) { } screenOffOn = false; }
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent i) { return null; }
}
