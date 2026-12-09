// Computador da criança: o ActivityWatch (AW) registra o que ela usa; um script no PC (public/pc/ponte.ps1)
// manda os trechos para cá a cada 5 min. Os pais veem o tempo e a linha do tempo do dia (programa, título, hora).
const express = require('express');
const crypto = require('crypto');
const { pool } = require('../db');
const { wrap, sha, today } = require('../util');
const { access } = require('../billing');

const TZ = process.env.TZ || 'America/Sao_Paulo';
const dayOf = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
const base = (req) => (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

// ---------- O que é jogo, vídeo ou outro ----------
const BROWSER = /chrome|msedge|firefox|opera|brave|vivaldi|iexplore|browser|arc\.exe/i;
const SITES = [ // no navegador, o site vem do título da janela
  ['YouTube', 'video', /youtube/i], ['Twitch', 'video', /twitch/i], ['TikTok', 'video', /tiktok/i], ['Netflix', 'video', /netflix/i],
  ['Prime Video', 'video', /prime video/i], ['Disney+', 'video', /disney\+/i], ['Globoplay', 'video', /globoplay/i], ['Kick', 'video', /\bkick\b/i],
  ['Crunchyroll', 'video', /crunchyroll/i], ['Kwai', 'video', /kwai/i], ['Instagram', 'video', /instagram/i],
  ['Roblox', 'game', /roblox/i], ['Poki', 'game', /poki/i], ['Friv', 'game', /friv/i], ['CrazyGames', 'game', /crazygames|crazy games/i],
  ['Jogos online', 'game', /click jogos|clickjogos|miniclip|\by8\b|coolmath|krunker|slither|agar\.io|jogos online/i],
];
const APPS = [ // programas: nome bonito e tipo
  ['Roblox', 'game', /roblox/i], ['Minecraft', 'game', /minecraft|javaw/i], ['Fortnite', 'game', /fortnite/i], ['Steam', 'game', /steam/i],
  ['Epic Games', 'game', /epicgames|unreal/i], ['Valorant', 'game', /valorant/i], ['League of Legends', 'game', /league ?of ?legends|leagueclient/i],
  ['Riot', 'game', /riotclient/i], ['Genshin Impact', 'game', /genshin/i], ['GTA', 'game', /gta/i], ['Rocket League', 'game', /rocketleague/i],
  ['Among Us', 'game', /among ?us/i], ['Brawlhalla', 'game', /brawlhalla/i], ['Terraria', 'game', /terraria/i], ['Stumble Guys', 'game', /stumble/i],
  ['Fall Guys', 'game', /fallguys|fall ?guys/i], ['Emulador Android', 'game', /hd-player|bluestacks|ldplayer|gameloop|memu|nox/i],
  ['Xbox', 'game', /xboxapp|xboxpcapp|gamingservices/i], ['EA', 'game', /eadesktop|eaapp|origin\.exe/i], ['Ubisoft', 'game', /ubisoft|uplay/i],
  ['Counter-Strike', 'game', /cs2|csgo/i], ['Dota', 'game', /dota/i], ['Apex', 'game', /r5apex|apex/i], ['PUBG', 'game', /pubg|tslgame/i],
  ['Call of Duty', 'game', /cod\.exe|modernwarfare|blackops|warzone/i], ['Overwatch', 'game', /overwatch/i], ['Battle.net', 'game', /battle\.net/i],
  ['Emulador', 'game', /retroarch|dolphin|yuzu|ryujinx|pcsx2|ppsspp|citra|cemu/i],
  ['Filmes e TV', 'video', /video\.ui/i], ['VLC', 'video', /vlc/i], ['Netflix', 'video', /netflix/i], ['Disney+', 'video', /disney/i],
  ['Prime Video', 'video', /primevideo/i], ['Stremio', 'video', /stremio/i], ['Plex', 'video', /plex/i], ['Kodi', 'video', /kodi/i],
  ['Discord', 'other', /discord/i], ['WhatsApp', 'other', /whatsapp/i], ['Explorador de Arquivos', 'other', /^explorer\.exe$/i],
];
// "Título do vídeo - YouTube - Google Chrome" -> "Título do vídeo"
const cleanTitle = (t) => String(t || '')
  .replace(/\s*[-—|]\s*(google chrome|microsoft​?\s*edge|mozilla firefox|opera|brave|vivaldi)\s*$/i, '')
  .replace(/^\(\d+\)\s*/, '') // "(3) YouTube": contador de avisos
  .replace(/\s*[-—|]\s*(youtube|twitch|tiktok|netflix|kick|globoplay|instagram)\s*$/i, '').trim();
function kindOf(app, title, custom = {}) {
  const a = String(app || '').toLowerCase();
  if (BROWSER.test(a)) {
    const s = SITES.find(([, , re]) => re.test(title || ''));
    return s ? { label: s[0], kind: s[1], browser: true } : { label: 'Navegador', kind: 'other', browser: true };
  }
  const m = APPS.find(([, , re]) => re.test(a));
  const label = m ? m[0] : String(app || '').replace(/\.exe$/i, '') || '?';
  return { label, kind: custom[a] || (m ? m[1] : 'other'), browser: false };
}
const kinds = async (fid) => {
  const [[f]] = await pool.query('SELECT pc_kinds FROM families WHERE id=?', [fid]);
  try { return JSON.parse(f?.pc_kinds || '{}'); } catch { return {}; }
};
const view = (e, custom) => {
  const k = kindOf(e.app, e.title, custom);
  return { start: e.started_at.replace(' ', 'T') + 'Z', secs: e.secs, app: e.app, label: k.label, kind: k.kind, browser: k.browser, title: cleanTitle(e.title) };
};

// ---------- O computador manda o que foi usado ----------
const device = express.Router();
device.post('/usage', wrap(async (req, res) => {
  const tok = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '')?.[1];
  const [[l]] = tok ? await pool.query('SELECT id,family_id,kid_id FROM pc_links WHERE token_hash=?', [sha(tok)]) : [[]];
  if (!l) return res.status(401).json({ error: 'Este computador não está mais ligado ao GameTask. Ligue de novo pelo painel dos pais.' });
  const [[f]] = await pool.query('SELECT id,email,plan,paid_until,trial_ends FROM families WHERE id=?', [l.family_id]);
  if (!f || !access(f).active) return res.status(402).json({ error: 'O período de uso terminou.' });
  const list = req.body?.events;
  if (!Array.isArray(list) || list.length > 500) return res.status(400).json({ error: 'Envie de 0 a 500 trechos' });
  const now = Date.now(), rows = [];
  for (const e of list) {
    const t = new Date(e?.start), secs = Math.round(+e?.secs);
    if (isNaN(t) || t > now + 300000 || t < now - 60 * 86400000 || !(secs >= 1 && secs <= 86400)) continue; // ignora trecho estranho
    rows.push([l.id, l.family_id, l.kid_id, dayOf(t), t.toISOString().slice(0, 19).replace('T', ' '), secs,
      String(e.app || '?').slice(0, 80), String(e.title || '').slice(0, 200)]);
  }
  // o mesmo trecho chega de novo enquanto continua aberto: atualiza a duração sem duplicar
  if (rows.length) await pool.query(`INSERT INTO pc_events (pc_id,family_id,kid_id,day,started_at,secs,app,title) VALUES ?
    ON DUPLICATE KEY UPDATE secs=VALUES(secs), app=VALUES(app), title=VALUES(title)`, [rows]);
  await pool.query('UPDATE pc_links SET last_seen=NOW() WHERE id=?', [l.id]);
  res.json({ ok: true, saved: rows.length });
}));

// ---------- Painel dos pais ----------
const admin = express.Router();
const fullOnly = (req, res) => { if (req.actor?.full_access) return true; res.status(403).json({ error: 'Só um responsável com acesso completo pode fazer isso' }); return false; };
const ownKid = async (req, id) => (await pool.query('SELECT id,name FROM kids WHERE id=? AND family_id=? AND active=1', [id, req.fid]))[0][0];

admin.get('/', wrap(async (req, res) => {
  const [rows] = await pool.query(`SELECT l.id,l.kid_id,l.label,l.created_at,TIMESTAMPDIFF(SECOND,l.last_seen,NOW()) ago,k.name kid FROM pc_links l LEFT JOIN kids k ON k.id=l.kid_id
    WHERE l.family_id=? ORDER BY l.id`, [req.fid]);
  res.json(rows);
}));
// Liga um computador: devolve o arquivo "GameTask-PC.cmd" com a chave dentro (a chave só existe nele)
admin.post('/', wrap(async (req, res) => {
  if (!fullOnly(req, res)) return;
  const kid = await ownKid(req, +req.body.kid_id);
  if (!kid) return res.status(400).json({ error: 'Escolha quem usa este computador' });
  const label = String(req.body.label || `Computador de ${kid.name}`).trim().slice(0, 60);
  const token = crypto.randomBytes(32).toString('base64url');
  const [r] = await pool.query('INSERT INTO pc_links (family_id,kid_id,label,token_hash) VALUES (?,?,?,?)', [req.fid, kid.id, label, sha(token)]);
  const b = base(req);
  const cmd = ['@echo off', 'chcp 65001 >nul', 'title GameTask', 'echo Ligando este computador ao GameTask...',
    'if not exist "%LOCALAPPDATA%\\GameTask" mkdir "%LOCALAPPDATA%\\GameTask"',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol='Tls12'; Invoke-WebRequest -UseBasicParsing '${b}/pc/ponte.ps1' -OutFile (Join-Path $env:LOCALAPPDATA 'GameTask\\ponte.ps1')"`,
    `powershell -NoProfile -ExecutionPolicy Bypass -File "%LOCALAPPDATA%\\GameTask\\ponte.ps1" -Instalar -Chave ${token} -Base ${b}`,
    'echo.', 'pause', ''].join('\r\n');
  res.json({ id: r.insertId, file: 'GameTask-PC.cmd', cmd });
}));
admin.put('/:id(\\d+)', wrap(async (req, res) => {
  if (!fullOnly(req, res)) return;
  const kid = req.body.kid_id ? await ownKid(req, +req.body.kid_id) : null;
  if (req.body.kid_id && !kid) return res.status(400).json({ error: 'Filho não encontrado' });
  const label = typeof req.body.label === 'string' && req.body.label.trim() ? req.body.label.trim().slice(0, 60) : null;
  const [r] = await pool.query('UPDATE pc_links SET kid_id=COALESCE(?,kid_id), label=COALESCE(?,label) WHERE id=? AND family_id=?', [kid?.id || null, label, +req.params.id, req.fid]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Computador não encontrado' });
  res.json({ ok: true });
}));
// Desliga o computador e apaga tudo o que ele mandou
admin.delete('/:id(\\d+)', wrap(async (req, res) => {
  if (!fullOnly(req, res)) return;
  const [r] = await pool.query('DELETE FROM pc_links WHERE id=? AND family_id=?', [+req.params.id, req.fid]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Computador não encontrado' });
  await pool.query('DELETE FROM pc_events WHERE pc_id=? AND family_id=?', [+req.params.id, req.fid]);
  res.json({ ok: true });
}));
// Linha do tempo de um dia (ou busca por palavra nos últimos 60 dias)
admin.get('/day', wrap(async (req, res) => {
  const kid = await ownKid(req, +req.query.kid);
  if (!kid) return res.status(404).json({ error: 'Filho não encontrado' });
  const q = String(req.query.q || '').trim().slice(0, 60);
  const d = /^\d{4}-\d{2}-\d{2}$/.test(req.query.d || '') ? req.query.d : today();
  const [rows] = q
    ? await pool.query('SELECT started_at,secs,app,title FROM pc_events WHERE kid_id=? AND family_id=? AND (title LIKE ? OR app LIKE ?) ORDER BY started_at DESC LIMIT 300',
      [kid.id, req.fid, `%${q}%`, `%${q}%`])
    : await pool.query('SELECT started_at,secs,app,title FROM pc_events WHERE kid_id=? AND family_id=? AND day=? ORDER BY started_at', [kid.id, req.fid, d]);
  const custom = await kinds(req.fid), events = rows.map(e => view(e, custom));
  const total = { game: 0, video: 0, other: 0 }, by = new Map();
  for (const e of events) {
    total[e.kind] += e.secs;
    const k = e.browser ? 'site:' + e.label : e.app.toLowerCase();
    const x = by.get(k) || { label: e.label, kind: e.kind, app: e.browser ? null : e.app.toLowerCase(), secs: 0 };
    x.secs += e.secs; by.set(k, x);
  }
  const [[seen]] = await pool.query('SELECT MIN(TIMESTAMPDIFF(SECOND,last_seen,NOW())) ago FROM pc_links WHERE kid_id=? AND family_id=?', [kid.id, req.fid]);
  res.json({ day: d, q, total, top: [...by.values()].sort((a, b) => b.secs - a.secs).slice(0, 8), events, ago: seen?.ago ?? null });
}));
// Os pais dizem que um programa é jogo, vídeo ou outro (vale para todos os dias, inclusive os que já passaram)
admin.put('/kind', wrap(async (req, res) => {
  const app = String(req.body.app || '').toLowerCase().slice(0, 80), kind = req.body.kind;
  if (!app || BROWSER.test(app)) return res.status(400).json({ error: 'Programa inválido' });
  if (!['game', 'video', 'other', ''].includes(kind)) return res.status(400).json({ error: 'Tipo inválido' });
  const k = await kinds(req.fid);
  if (kind) k[app] = kind; else delete k[app];
  const s = JSON.stringify(k);
  if (s.length > 4000) return res.status(400).json({ error: 'Programas demais classificados' });
  await pool.query('UPDATE families SET pc_kinds=? WHERE id=?', [s, req.fid]);
  res.json({ ok: true });
}));

// Resumo para os cards dos filhos: segundos no computador hoje e há quantos segundos o PC mandou notícia
// ("ago" calculado no banco: não depende do fuso do MySQL)
async function todayByKid(fid) {
  const [s] = await pool.query('SELECT kid_id, SUM(secs) secs FROM pc_events WHERE family_id=? AND day=? GROUP BY kid_id', [fid, today()]);
  const [l] = await pool.query('SELECT kid_id, MIN(TIMESTAMPDIFF(SECOND,last_seen,NOW())) ago FROM pc_links WHERE family_id=? GROUP BY kid_id', [fid]);
  const out = {};
  for (const x of l) out[x.kid_id] = { secs: 0, ago: x.ago };
  for (const x of s) if (out[x.kid_id]) out[x.kid_id].secs = +x.secs;
  return out;
}

module.exports = { device, admin, todayByKid, kindOf, cleanTitle };
