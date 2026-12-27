package br.com.startingpro.gametask;

import android.Manifest;
import android.app.AlarmManager;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;

/**
 * Ponte entre o site do GameTask e o alarme do Android.
 * O site manda a lista de alarmes dos próximos dias (sync); o app marca cada um como despertador.
 */
@CapacitorPlugin(name = "GtAlarm", permissions = {
    @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }),
    @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
})
public class AlarmPlugin extends Plugin {

    /** items: [{ id, at (ms), title, body }] — substitui tudo que estava marcado */
    @PluginMethod
    public void sync(PluginCall call) {
        JSArray items = call.getArray("items", new JSArray());
        Context ctx = getContext();
        AlarmScheduler.replace(ctx, items);
        JSObject r = new JSObject();
        r.put("scheduled", AlarmScheduler.count(ctx));
        r.put("exact", AlarmScheduler.canExact(ctx));
        call.resolve(r);
    }

    /** O que falta liberar para o alarme tocar na hora certa e por cima da tela */
    @PluginMethod
    public void check(PluginCall call) {
        Context ctx = getContext();
        JSObject r = new JSObject();
        r.put("exact", AlarmScheduler.canExact(ctx));
        r.put("notifications", Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED);
        boolean fs = true;
        if (Build.VERSION.SDK_INT >= 34) fs = ((NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE)).canUseFullScreenIntent();
        r.put("fullScreen", fs);
        android.os.PowerManager pm = (android.os.PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        r.put("battery", pm.isIgnoringBatteryOptimizations(ctx.getPackageName()));
        r.put("xiaomi", "xiaomi".equalsIgnoreCase(Build.MANUFACTURER) || "redmi".equalsIgnoreCase(Build.BRAND) || "poco".equalsIgnoreCase(Build.BRAND));
        r.put("scheduled", AlarmScheduler.count(ctx));
        // o resto do assistente "Preparar este aparelho": ligações, atualização sozinha e bloqueio de apps
        r.put("mic", getPermissionState("microphone") == PermissionState.GRANTED);
        r.put("install", Build.VERSION.SDK_INT < 26 || ctx.getPackageManager().canRequestPackageInstalls());
        r.put("usage", usageOk(ctx));
        r.put("overlay", Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(ctx));
        call.resolve(r);
    }

    private static boolean usageOk(Context ctx) {
        android.app.AppOpsManager ops = (android.app.AppOpsManager) ctx.getSystemService(Context.APP_OPS_SERVICE);
        int mode = Build.VERSION.SDK_INT >= 29 ? ops.unsafeCheckOpNoThrow(android.app.AppOpsManager.OPSTR_GET_USAGE_STATS, android.os.Process.myUid(), ctx.getPackageName())
            : ops.checkOpNoThrow(android.app.AppOpsManager.OPSTR_GET_USAGE_STATS, android.os.Process.myUid(), ctx.getPackageName());
        return mode == android.app.AppOpsManager.MODE_ALLOWED;
    }

    /** Endereço deste celular no Firebase, para o servidor mandar recados com o app fechado */
    @PluginMethod
    public void fcmToken(PluginCall call) {
        try {
            com.google.firebase.messaging.FirebaseMessaging.getInstance().getToken().addOnCompleteListener(t -> {
                if (!t.isSuccessful() || t.getResult() == null) { call.reject("Sem token do Firebase"); return; }
                BlockStore.prefs(getContext()).edit().putString("fcm", t.getResult()).apply(); // o vigia se identifica com ele (qual aparelho)
                JSObject r = new JSObject(); r.put("token", t.getResult()); call.resolve(r);
            });
        } catch (Exception e) { call.reject("Firebase indisponível"); }
    }

    // ---------- Bloqueio de apps ----------
    /** Permissões do bloqueio: Acesso ao uso e Sobrepor a outros apps */
    @PluginMethod
    public void blockCheck(PluginCall call) {
        Context ctx = getContext();
        JSObject r = new JSObject();
        r.put("usage", usageOk(ctx));
        r.put("overlay", Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(ctx));
        r.put("guard", GuardService.on(ctx));
        r.put("admin", AdminReceiver.on(ctx));
        r.put("on", BlockStore.enabled(ctx));
        r.put("pin", BlockStore.hasPin(ctx));
        r.put("groups", BlockStore.groups(ctx));
        BlockService.sync(ctx); // garante o vigia ligado quando o bloqueio está ativo
        call.resolve(r);
    }

    /** Apps que aparecem na tela inicial: nome, pacote e ícone pequeno */
    @PluginMethod
    public void listApps(PluginCall call) {
        android.content.pm.PackageManager pm = getContext().getPackageManager();
        Intent main = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        JSArray out = new JSArray();
        java.util.Set<String> seen = new java.util.HashSet<>();
        for (android.content.pm.ResolveInfo ri : pm.queryIntentActivities(main, 0)) {
            String pkg = ri.activityInfo.packageName;
            if (pkg.equals(getContext().getPackageName()) || !seen.add(pkg)) continue;
            JSObject a = new JSObject();
            a.put("pkg", pkg);
            a.put("label", String.valueOf(ri.loadLabel(pm)));
            try {
                android.graphics.drawable.Drawable d = ri.loadIcon(pm);
                android.graphics.Bitmap bmp = android.graphics.Bitmap.createBitmap(64, 64, android.graphics.Bitmap.Config.ARGB_8888);
                android.graphics.Canvas cv = new android.graphics.Canvas(bmp);
                d.setBounds(0, 0, 64, 64); d.draw(cv);
                java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                bmp.compress(android.graphics.Bitmap.CompressFormat.PNG, 90, bo);
                a.put("icon", "data:image/png;base64," + android.util.Base64.encodeToString(bo.toByteArray(), android.util.Base64.NO_WRAP));
            } catch (Exception ignored) { }
            out.put(a);
        }
        JSObject r = new JSObject(); r.put("apps", out); call.resolve(r);
    }

    /** Salva as regras: on, groups {pacote: game|video|always|free}, pin (opcional) */
    @PluginMethod
    public void blockSave(PluginCall call) {
        Context ctx = getContext();
        JSObject g = call.getObject("groups", new JSObject());
        String pin = call.getString("pin", "");
        BlockStore.save(ctx, call.getBoolean("on", false), g.toString(), pin.isEmpty() ? null : BlockStore.sha(pin));
        BlockService.sync(ctx);
        call.resolve();
    }

    /** Até quando cada grupo está liberado: { game: ms, video: ms } (vem do cronômetro do tempo de tela) */
    @PluginMethod
    public void blockAllow(PluginCall call) {
        BlockStore.setAllowed(getContext(), call.getObject("allowed", new JSObject()).toString());
        if (call.hasOption("kid")) BlockStore.setKid(getContext(), call.getInt("kid", 0), call.getObject("map", new JSObject()).toString());
        if (call.hasOption("ends")) BlockStore.setWarn(getContext(), call.getLong("ends", 0L), call.getString("etitle", ""));
        BlockService.sync(getContext()); // liga ou desliga o vigia conforme precisar
        BlockService.poll(getContext()); // confere com o servidor logo depois de mudar a criança ou o mapa
        call.resolve();
    }

    /** Escolhas deste aparelho vindas da conta (modo e avisos falados) */
    @PluginMethod
    public void setPrefs(PluginCall call) {
        String m = call.getString("mode", "sound");
        BlockStore.setPrefs(getContext(), m.equals("vibrate") || m.equals("silent") ? m : "sound", call.getBoolean("warn", true));
        call.resolve();
    }

    // ---------- Atualizar o app pelo próprio app ----------
    /** versão instalada e se este app sabe se atualizar sozinho (só a versão baixada do site; a da Play Store não) */
    @PluginMethod
    public void appInfo(PluginCall call) {
        Context ctx = getContext();
        JSObject r = new JSObject();
        try {
            android.content.pm.PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            r.put("versionCode", Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode);
            r.put("versionName", pi.versionName);
        } catch (Exception e) { r.put("versionCode", 0); }
        r.put("canSelfUpdate", BuildConfig.SELF_UPDATE);
        r.put("canInstall", Build.VERSION.SDK_INT < 26 || ctx.getPackageManager().canRequestPackageInstalls());
        call.resolve(r);
    }

    /** Baixa o APK do site e entrega ao instalador do Android. O Android pode pedir a confirmação (e se o app foi instalado por ele, nas próximas vezes pode ser sem perguntar). */
    @PluginMethod
    public void updateApp(PluginCall call) {
        final Context ctx = getContext();
        if (!BuildConfig.SELF_UPDATE) { call.reject("Este app é atualizado pela loja."); return; }
        if (Build.VERSION.SDK_INT >= 26 && !ctx.getPackageManager().canRequestPackageInstalls()) { call.reject("permission"); return; }
        final String url = call.getString("url", "");
        if (!url.startsWith(AlarmPlugin.SITE + "/")) { call.reject("Endereço inválido."); return; }
        BlockStore.installGrace(ctx, 5 * 60 * 1000); // Play Store e instalador livres durante a atualização
        new Thread(() -> {
            java.net.HttpURLConnection c = null;
            android.content.pm.PackageInstaller.Session s = null;
            try {
                c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                c.setConnectTimeout(10000); c.setReadTimeout(20000);
                if (c.getResponseCode() != 200) { call.reject("O servidor não respondeu (" + c.getResponseCode() + ")."); return; }
                long total = c.getContentLengthLong();
                android.content.pm.PackageInstaller pi = ctx.getPackageManager().getPackageInstaller();
                android.content.pm.PackageInstaller.SessionParams sp = new android.content.pm.PackageInstaller.SessionParams(android.content.pm.PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                sp.setAppPackageName(ctx.getPackageName());
                if (Build.VERSION.SDK_INT >= 31) sp.setRequireUserAction(android.content.pm.PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
                int id = pi.createSession(sp);
                s = pi.openSession(id);
                try (java.io.InputStream in = c.getInputStream(); java.io.OutputStream out = s.openWrite("gametask", 0, total > 0 ? total : -1)) {
                    byte[] buf = new byte[65536]; long done = 0; int n, last = -1;
                    while ((n = in.read(buf)) > 0) {
                        out.write(buf, 0, n); done += n;
                        int pct = total > 0 ? (int) (done * 100 / total) : 0;
                        if (pct != last) { last = pct; JSObject e = new JSObject(); e.put("pct", pct); notifyListeners("updateProgress", e); }
                    }
                    s.fsync(out);
                }
                Intent i = new Intent(ctx, InstallReceiver.class).setAction("br.com.startingpro.gametask.INSTALL");
                android.app.PendingIntent pend = android.app.PendingIntent.getBroadcast(ctx, id, i, android.app.PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? android.app.PendingIntent.FLAG_MUTABLE : 0));
                s.commit(pend.getIntentSender());
                s = null;
                call.resolve();
            } catch (Exception e) {
                if (s != null) { try { s.abandon(); } catch (Exception ignored) { } }
                BlockStore.installGrace(ctx, 0);
                call.reject("Não deu para baixar a atualização. Confira a internet e tente de novo.");
            } finally { if (c != null) c.disconnect(); }
        }).start();
    }

    // ---------- Arquivos do app dentro do celular ----------
    /**
     * Depois de um Deploy: lê a lista do servidor, baixa só os arquivos que mudaram (o resto copia do que já está no
     * celular) e devolve a pasta pronta. A troca acontece em webApply, quando a tela estiver livre.
     */
    @PluginMethod
    public void webSync(PluginCall call) {
        final Context ctx = getContext();
        new Thread(() -> {
            try {
                org.json.JSONObject man = new org.json.JSONObject(readText(new java.net.URL(SITE + "/api/web-manifest").openStream()));
                String v = man.getString("v");
                if (!v.matches("[0-9a-f]{6,40}")) throw new Exception("versão inválida");
                java.io.File root = new java.io.File(ctx.getFilesDir(), "web"), dir = new java.io.File(root, v);
                if (new java.io.File(dir, ".ok").exists()) { JSObject r = new JSObject(); r.put("path", dir.getAbsolutePath()); r.put("v", v); r.put("got", 0); call.resolve(r); return; }
                // o que já existe: a pasta em uso (se houver) e os arquivos que vieram dentro do APK
                android.content.SharedPreferences prefs = ctx.getSharedPreferences(com.getcapacitor.plugin.WebView.WEBVIEW_PREFS_NAME, Context.MODE_PRIVATE);
                String cur = prefs.getString(com.getcapacitor.plugin.WebView.CAP_SERVER_PATH, "");
                java.io.File curDir = cur == null || cur.isEmpty() ? null : new java.io.File(cur);
                java.io.File curMan = curDir == null ? null : new java.io.File(curDir, "web-manifest.json");
                java.util.Map<String, String> curH = hashes(curMan != null && curMan.exists() ? readText(new java.io.FileInputStream(curMan)) : null);
                java.util.Map<String, String> apkH = new java.util.HashMap<>();
                try { apkH = hashes(readText(ctx.getAssets().open("public/web-manifest.json"))); } catch (Exception ignored) { }
                java.io.File tmp = new java.io.File(root, v + ".tmp");
                wipe(tmp); tmp.mkdirs();
                org.json.JSONArray files = man.getJSONArray("files");
                int got = 0;
                for (int i = 0; i < files.length(); i++) {
                    org.json.JSONObject f = files.getJSONObject(i);
                    String p = f.getString("p"), h = f.getString("h");
                    if (p.contains("..") || p.startsWith("/")) continue;
                    java.io.File out = new java.io.File(tmp, p);
                    out.getParentFile().mkdirs();
                    if (curDir != null && h.equals(curH.get(p)) && new java.io.File(curDir, p).exists()) copy(new java.io.FileInputStream(new java.io.File(curDir, p)), out);
                    else if (h.equals(apkH.get(p))) copy(ctx.getAssets().open("public/" + p), out);
                    else {
                        java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(SITE + f.optString("u", "/" + Uri.encode(p, "/"))).openConnection();
                        c.setConnectTimeout(10000); c.setReadTimeout(20000);
                        if (c.getResponseCode() != 200) throw new Exception("arquivo " + p + ": " + c.getResponseCode());
                        copy(c.getInputStream(), out); c.disconnect(); got++;
                    }
                }
                java.io.FileOutputStream mo = new java.io.FileOutputStream(new java.io.File(tmp, "web-manifest.json"));
                mo.write(man.toString().getBytes("UTF-8")); mo.close();
                wipe(dir);
                if (!tmp.renameTo(dir)) throw new Exception("não deu para trocar a pasta");
                new java.io.File(dir, ".ok").createNewFile();
                // limpa versões antigas (fica só a nova e a que está em uso)
                java.io.File[] old = root.listFiles();
                if (old != null) for (java.io.File o : old) if (!o.equals(dir) && (curDir == null || !o.equals(curDir))) wipe(o);
                JSObject r = new JSObject(); r.put("path", dir.getAbsolutePath()); r.put("v", v); r.put("got", got);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Não deu para baixar a versão nova: " + e.getMessage());
            }
        }).start();
    }

    /** Passa a abrir o app pela pasta baixada (vale também nas próximas aberturas) e recarrega a tela. */
    @PluginMethod
    public void webApply(PluginCall call) {
        String p = call.getString("path", "");
        java.io.File dir = new java.io.File(p);
        java.io.File root = new java.io.File(getContext().getFilesDir(), "web");
        if (!new java.io.File(dir, ".ok").exists() || !root.equals(dir.getParentFile())) { call.reject("Pasta inválida"); return; }
        getContext().getSharedPreferences(com.getcapacitor.plugin.WebView.WEBVIEW_PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putString(com.getcapacitor.plugin.WebView.CAP_SERVER_PATH, dir.getAbsolutePath()).apply();
        call.resolve();
        getBridge().setServerBasePath(dir.getAbsolutePath());
    }

    /** Liga a voz durante o carregamento, para a primeira leitura de tarefa não demorar */
    @PluginMethod
    public void voiceWarm(PluginCall call) {
        Speaker.warm(getContext());
        call.resolve();
    }

    private static java.util.Map<String, String> hashes(String json) {
        java.util.Map<String, String> m = new java.util.HashMap<>();
        if (json == null) return m;
        try {
            org.json.JSONArray a = new org.json.JSONObject(json).getJSONArray("files");
            for (int i = 0; i < a.length(); i++) m.put(a.getJSONObject(i).getString("p"), a.getJSONObject(i).getString("h"));
        } catch (Exception ignored) { }
        return m;
    }

    private static String readText(java.io.InputStream in) throws java.io.IOException {
        try (java.io.InputStream i = in) {
            java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[16384]; int n;
            while ((n = i.read(buf)) > 0) b.write(buf, 0, n);
            return b.toString("UTF-8");
        }
    }

    private static void copy(java.io.InputStream in, java.io.File out) throws java.io.IOException {
        try (java.io.InputStream i = in; java.io.OutputStream o = new java.io.FileOutputStream(out)) {
            byte[] buf = new byte[65536]; int n;
            while ((n = i.read(buf)) > 0) o.write(buf, 0, n);
        }
    }

    private static void wipe(java.io.File f) {
        if (f == null || !f.exists()) return;
        java.io.File[] k = f.listFiles();
        if (k != null) for (java.io.File c : k) wipe(c);
        f.delete();
    }

    static final String SITE = "https://gametask.startingpro.com.br";

    // ---------- Som do fim do tempo escolhido pela família ----------
    @PluginMethod
    public void soundSet(PluginCall call) {
        try {
            byte[] b = android.util.Base64.decode(call.getString("data", ""), android.util.Base64.DEFAULT);
            if (b.length < 200 || b.length > 1024 * 1024) { call.reject("Arquivo inválido"); return; }
            java.io.File f = new java.io.File(getContext().getFilesDir(), "end_sound");
            try (java.io.FileOutputStream o = new java.io.FileOutputStream(f)) { o.write(b); }
            call.resolve();
        } catch (Exception e) { call.reject("Não deu para guardar o som"); }
    }

    @PluginMethod
    public void soundClear(PluginCall call) { new java.io.File(getContext().getFilesDir(), "end_sound").delete(); call.resolve(); }

    // ---------- Digital (biometria do Android) ----------
    /** available: há digital/rosto cadastrado; enrolled: o painel já está ligado à digital neste aparelho */
    @PluginMethod
    public void bioCheck(PluginCall call) {
        JSObject r = new JSObject();
        r.put("available", Bio.available(getContext()));
        r.put("none", Bio.noneEnrolled(getContext()));
        r.put("enrolled", !Bio.token(getContext()).isEmpty());
        call.resolve(r);
    }

    /** Pede a digital e guarda a chave do painel (token) neste aparelho */
    @PluginMethod
    public void bioSave(PluginCall call) {
        String token = call.getString("token", "");
        if (token.isEmpty()) { call.reject("Sem chave"); return; }
        getActivity().runOnUiThread(() -> Bio.prompt((androidx.fragment.app.FragmentActivity) getActivity(), "Ativar a digital", "Confirme com a sua digital",
            () -> { Bio.save(getContext(), token); call.resolve(); }, (msg) -> call.reject(msg)));
    }

    /** Pede a digital e devolve a chave do painel */
    @PluginMethod
    public void bioGet(PluginCall call) {
        String token = Bio.token(getContext());
        if (token.isEmpty()) { call.reject("Digital não ativada neste aparelho"); return; }
        getActivity().runOnUiThread(() -> Bio.prompt((androidx.fragment.app.FragmentActivity) getActivity(), "Painel dos pais", "Use a sua digital para entrar",
            () -> { JSObject r = new JSObject(); r.put("token", token); call.resolve(r); }, (msg) -> call.reject(msg)));
    }

    @PluginMethod
    public void bioClear(PluginCall call) { Bio.save(getContext(), ""); call.resolve(); }

    // ---------- Ligação da família ----------
    /** Ligação atendida ou recusada na tela do Android enquanto o site estava fechado (lê e apaga) */
    @PluginMethod
    public void callPending(PluginCall call) {
        android.content.SharedPreferences p = getContext().getSharedPreferences("gt_call", Context.MODE_PRIVATE);
        JSObject r = new JSObject();
        r.put("answer", p.getString("answer", ""));
        r.put("declined", p.getString("declined", ""));
        p.edit().clear().apply();
        call.resolve(r);
    }

    /** Viva-voz durante a ligação (desligado volta para o modo normal) */
    @PluginMethod
    public void speaker(PluginCall call) {
        android.media.AudioManager am = (android.media.AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        boolean on = call.getBoolean("on", true), end = call.getBoolean("end", false);
        am.setMode(end ? android.media.AudioManager.MODE_NORMAL : android.media.AudioManager.MODE_IN_COMMUNICATION);
        am.setSpeakerphoneOn(!end && on);
        call.resolve();
    }

    /** Fala o texto com a voz do Android (no app, o site não tem voz própria) */
    @PluginMethod
    public void speak(PluginCall call) {
        Context ctx = getContext();
        boolean loud = call.getBoolean("loud", false);
        Speaker.say(ctx, call.getString("text", ""), null, loud);
        android.media.AudioManager am = (android.media.AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        int stream = loud ? android.media.AudioManager.STREAM_ALARM : android.media.AudioManager.STREAM_MUSIC;
        JSObject r = new JSObject();
        r.put("vol", am.getStreamVolume(stream)); // 0 = volume no mínimo: o app avisa para aumentar
        call.resolve(r);
    }

    @PluginMethod
    public void stopSpeak(PluginCall call) { Speaker.stop(); call.resolve(); }

    @PluginMethod
    public void askNotifications(PluginCall call) {
        if (Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED) { check(call); return; }
        requestPermissionForAlias("notifications", call, "afterNotif");
    }

    @PermissionCallback
    private void afterNotif(PluginCall call) { check(call); }

    @PluginMethod
    public void askMic(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) { check(call); return; }
        requestPermissionForAlias("microphone", call, "afterNotif");
    }

    /** Abre a tela do Android para liberar "Alarmes e lembretes" ou "Notificações em tela cheia" */
    @PluginMethod
    public void openSettings(PluginCall call) {
        Context ctx = getContext();
        String what = call.getString("what", "exact");
        Intent i;
        if ("exact".equals(what) && Build.VERSION.SDK_INT >= 31) {
            i = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + ctx.getPackageName()));
        } else if ("appinfo".equals(what)) {
            i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.getPackageName()));
        } else if ("install".equals(what) && Build.VERSION.SDK_INT >= 26) {
            i = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + ctx.getPackageName()));
        } else if ("usage".equals(what)) {
            i = new Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS);
        } else if ("overlay".equals(what) && Build.VERSION.SDK_INT >= 23) {
            i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + ctx.getPackageName()));
        } else if ("admin".equals(what)) {
            i = new Intent(android.app.admin.DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                .putExtra(android.app.admin.DevicePolicyManager.EXTRA_DEVICE_ADMIN, new android.content.ComponentName(ctx, AdminReceiver.class))
                .putExtra(android.app.admin.DevicePolicyManager.EXTRA_ADD_EXPLANATION, "Assim o GameTask não pode ser desinstalado sem um responsável. Ele não apaga, trava nem lê nada.");
        } else if ("guard".equals(what)) {
            i = new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS);
        } else if ("battery".equals(what)) {
            i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + ctx.getPackageName()));
        } else if ("autostart".equals(what)) { // Xiaomi: tela "Início automático"
            i = new Intent().setComponent(new android.content.ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"));
        } else if ("fullScreen".equals(what) && Build.VERSION.SDK_INT >= 34) {
            i = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + ctx.getPackageName()));
        } else {
            i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, ctx.getPackageName());
        }
        BlockStore.settingsGrace(ctx, 3 * 60 * 1000);
        // a tela de "administrador do dispositivo" recusa abrir como nova tarefa: abre por cima do app
        if ("admin".equals(what) && getActivity() != null) {
            try { getActivity().startActivity(i); call.resolve(); return; } catch (Exception ignored) { }
        }
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

        try { ctx.startActivity(i); }
        catch (Exception e) { // tela da marca não existe: abre os detalhes do app
            try { ctx.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.getPackageName())).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
            catch (Exception e2) { call.reject("Não deu para abrir as configurações"); return; }
        }
        call.resolve();
    }

    /** Toca um alarme de teste daqui a alguns segundos */
    @PluginMethod
    public void test(PluginCall call) {
        int secs = call.getInt("seconds", 5);
        String title = call.getString("title", "Teste do alarme do GameTask");
        AlarmScheduler.scheduleOne(getContext(), "teste", System.currentTimeMillis() + secs * 1000L, title, "Se você está ouvindo, está funcionando.", call.getString("icon", ""));
        call.resolve();
    }
}
