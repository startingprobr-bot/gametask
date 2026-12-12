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
    public CharSequence onDisableRequested(Context c, Intent i) {
        return "Sem isso, o GameTask pode ser desinstalado e o bloqueio de jogos e vídeos para de funcionar.";
    }

    static boolean on(Context c) {
        android.app.admin.DevicePolicyManager dpm = (android.app.admin.DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
        return dpm != null && dpm.isAdminActive(new android.content.ComponentName(c, AdminReceiver.class));
    }
}
