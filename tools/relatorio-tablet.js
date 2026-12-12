#!/usr/bin/env node
// Relatório do que foi feito num aparelho Android nas últimas 24 h, lido pelo cabo (adb).
// Uso: node tools/relatorio-tablet.js        (com o aparelho ligado e a Depuração USB permitida)
//      node tools/relatorio-tablet.js arquivo.txt   (lê uma saída de "adb shell dumpsys usagestats" já salva)
// Mostra: quanto tempo cada app ficou na tela, quando o bloqueio do GameTask apareceu, e o que é suspeito
// (desinstalar app, abrir Configurações, apps recentes várias vezes, GameTask fora do aparelho).
const { execFileSync } = require('child_process');
const fs = require('fs');

const ADB = process.env.ADB || 'C:/dev/android-sdk/platform-tools/adb.exe';
const adb = (...a) => execFileSync(ADB, a, { encoding: 'utf8', maxBuffer: 64 << 20 });
const GT = 'br.com.startingpro.gametask';

function parse(text) {
  const users = {}; let u = null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^user=(\d+)/); if (m) { u = users[m[1]] = []; continue; }
    const e = line.match(/time="([^"]+)" type=(\S+)(?: package=(\S+))?(?: class=(\S+))?/);
    if (e && u) u.push({ t: new Date(e[1].replace(' ', 'T')), type: e[2], pkg: e[3] || '', cls: e[4] || '' });
  }
  return users;
}

const hhmm = (d) => d.toTimeString().slice(0, 5);
const min = (ms) => ms < 60000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60000)} min`;
const HOME = /launcher|systemui/;

function report(events) {
  const time = new Map(), alerts = [], blocks = [];
  let cur = null; const recents = [];
  const stop = (t) => { if (cur) time.set(cur.pkg, (time.get(cur.pkg) || 0) + Math.max(0, t - cur.t)); cur = null; };
  for (const e of events) {
    if (e.type === 'SCREEN_NON_INTERACTIVE' || e.type === 'DEVICE_SHUTDOWN') stop(e.t);
    if (e.type === 'DEVICE_STARTUP') alerts.push([e.t, 'Aparelho ligado (reiniciou)']);
    if (e.type === 'ACTIVITY_PAUSED' && cur && cur.pkg === e.pkg) stop(e.t);
    if (e.type !== 'ACTIVITY_RESUMED') continue;
    stop(e.t);
    if (!HOME.test(e.pkg)) cur = { pkg: e.pkg, t: e.t };
    if (/RecentsActivity/.test(e.cls)) recents.push(e.t);
    if (/Uninstall/.test(e.cls)) alerts.push([e.t, 'Abriu o DESINSTALADOR de apps']);
    if (/packageinstaller/.test(e.pkg) && /Install(Start|Staging|Installing)|PackageInstallerActivity/.test(e.cls)) alerts.push([e.t, 'Instalou um app (de fora da loja)']);
    if (e.pkg === 'com.android.settings') alerts.push([e.t, 'Abriu as Configurações']);
    if (e.pkg === GT && /BlockActivity/.test(e.cls)) blocks.push(e.t);
  }
  if (events.length) stop(events[events.length - 1].t);
  // "Parar" fica na tela de recentes: várias aberturas em poucos minutos é sinal de alguém mexendo no GameTask
  for (let i = 0; i < recents.length; i++) {
    let j = i; while (j + 1 < recents.length && recents[j + 1] - recents[i] < 5 * 60000) j++;
    const n = j - i + 1;
    if (n >= 3) { alerts.push([recents[i], `Abriu os apps recentes ${n} vezes em poucos minutos (onde fica o "Parar")`]); i = j; }
  }
  return { time, alerts: alerts.sort((a, b) => a[0] - b[0]), blocks };
}

function main() {
  let text;
  if (process.argv[2]) text = fs.readFileSync(process.argv[2], 'utf8');
  else {
    if (!/\tdevice/.test(adb('devices'))) { console.log('Nenhum aparelho ligado. Ligue o cabo e toque em "Permitir" no aparelho.'); process.exit(1); }
    text = adb('shell', 'dumpsys', 'usagestats');
    const has = (() => { try { return adb('shell', 'pm', 'path', GT).includes('package:'); } catch { return false; } })();
    console.log(has ? '✓ GameTask instalado' : '✗ GameTask NÃO está instalado neste aparelho');
    try { console.log('Perfil em uso agora:', adb('shell', 'am', 'get-current-user').trim(), '(0 = principal)'); } catch {}
  }
  for (const [u, ev] of Object.entries(parse(text))) {
    if (!ev.length) continue;
    const { time, alerts, blocks } = report(ev);
    console.log(`\n===== Perfil ${u} · ${ev[0].t.toLocaleString('pt-BR')} até ${ev[ev.length - 1].t.toLocaleString('pt-BR')} =====`);
    console.log('\nTempo na tela por app:');
    [...time].filter(([, ms]) => ms >= 30000).sort((a, b) => b[1] - a[1]).forEach(([p, ms]) => console.log(`  ${min(ms).padStart(7)}  ${p}`));
    console.log(`\nTela de bloqueio do GameTask apareceu ${blocks.length} vez(es)${blocks.length ? ': ' + blocks.slice(-10).map(hhmm).join(', ') : ''}`);
    console.log('\nO que chama atenção:');
    if (!alerts.length) console.log('  nada');
    for (const [t, a] of alerts) console.log(`  ${t.toLocaleString('pt-BR').slice(0, 17)}  ${a}`);
  }
}

if (require.main === module) main();
module.exports = { parse, report };
