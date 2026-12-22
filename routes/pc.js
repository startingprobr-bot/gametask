// Computador da família: o ActivityWatch (AW) registra o que é usado; um script no PC (public/pc/ponte.ps1) pergunta quem está usando e
// manda os trechos para cá a cada 5 min. Os pais veem o tempo e a linha do tempo do dia (programa, título, hora).
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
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
// a chave do computador (Authorization: Bearer) -> o vínculo; responde 401/402 e devolve null se não vale
async function pcAuth(req, res) {
  const tok = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '')?.[1];
  const [[l]] = tok ? await pool.query('SELECT id,family_id,kid_id,ask FROM pc_links WHERE token_hash=?', [sha(tok)]) : [[]];
  if (!l) { res.status(401).json({ error: 'Este computador não está mais ligado ao GameTask. Ligue de novo pelo painel dos pais.' }); return null; }
  const [[f]] = await pool.query('SELECT id,email,plan,paid_until,trial_ends FROM families WHERE id=?', [l.family_id]);
  if (!f || !access(f).active) { res.status(402).json({ error: 'O período de uso terminou.' }); return null; }
  return l;
}
const kidsOf = async (fid) => (await pool.query('SELECT id,name,color,(pin_hash IS NOT NULL) has_pin,GREATEST(0,COALESCE(TIMESTAMPDIFF(SECOND,NOW(),pc_until),0)) pc_left FROM kids WHERE family_id=? AND active=1 AND adult=0 ORDER BY id', [fid]))[0]
  .map(({ pc_left, ...k }) => ({ ...k, has_pin: !!k.has_pin, left: +pc_left })); // left = segundos de computador liberado

// "Quem vai usar o computador?": os filhos (se cada um tem PIN e quanto tempo tem liberado), se a família limita o tempo,
// e se os pais pediram pelo celular para abrir para alguém (open: id do filho ou 0 = responsável; vale 3 min e uma vez só)
device.get('/who', wrap(async (req, res) => {
  const l = await pcAuth(req, res); if (!l) return;
  const [[f]] = await pool.query('SELECT pc_limit FROM families WHERE id=?', [l.family_id]);
  const [[o]] = await pool.query('SELECT open_kid FROM pc_links WHERE id=? AND open_kid IS NOT NULL AND open_at > NOW() - INTERVAL 3 MINUTE', [l.id]);
  if (o) await pool.query('UPDATE pc_links SET open_kid=NULL WHERE id=?', [l.id]);
  // ask: se a janela pergunta quem vai usar (kid = não pergunta, o tempo vai para o filho do computador; off = não pergunta nem conta)
  res.json({ kids: await kidsOf(l.family_id), limit: !!f?.pc_limit, open: o ? o.open_kid : null, ask: l.ask || 'ask', owner: l.kid_id });
}));
// Confere quem escolheu: responsável sempre com o PIN dos pais; filho só se os pais deram um PIN a ele. 5 erros por minuto.
const whoFails = new Map();
device.post('/who', wrap(async (req, res) => {
  const l = await pcAuth(req, res); if (!l) return;
  const now = Date.now(), tries = (whoFails.get(l.id) || []).filter(t => now - t < 60000);
  if (tries.length >= 5) return res.status(429).json({ error: 'Muitas tentativas. Espere 1 minuto.' });
  const pin = String(req.body?.pin || '');
  let hashes;
  if (req.body?.parent) hashes = (await pool.query('SELECT pin_hash FROM members WHERE family_id=? AND active=1', [l.family_id]))[0].map(m => m.pin_hash);
  else {
    const [[k]] = await pool.query('SELECT pin_hash,GREATEST(0,COALESCE(TIMESTAMPDIFF(SECOND,NOW(),pc_until),0)) pc_left FROM kids WHERE id=? AND family_id=? AND active=1', [+req.body?.kid, l.family_id]);
    if (!k) return res.status(404).json({ error: 'Filho não encontrado' });
    const [[f]] = await pool.query('SELECT pc_limit FROM families WHERE id=?', [l.family_id]);
    if (f?.pc_limit && !(+k.pc_left > 0)) return res.status(403).json({ error: 'Sem tempo liberado no computador. Peça aos pais no GameTask.' });
    if (!k.pin_hash) return res.json({ ok: true });
    hashes = [k.pin_hash];
  }
  for (const h of hashes) if (h && await bcrypt.compare(pin, h)) { whoFails.delete(l.id); return res.json({ ok: true }); }
  tries.push(now); whoFails.set(l.id, tries);
  res.status(401).json({ error: pin ? 'PIN incorreto' : 'Digite o PIN' });
}));

device.post('/usage', wrap(async (req, res) => {
  const l = await pcAuth(req, res); if (!l) return;
  const list = req.body?.events;
  if (!Array.isArray(list) || list.length > 500) return res.status(400).json({ error: 'Envie de 0 a 500 trechos' });
  const now = Date.now(), rows = [], kids = new Set((await kidsOf(l.family_id)).map(k => k.id));
  for (const e of list) {
    const kid = kids.has(+e?.kid) ? +e.kid : l.kid_id; // quem estava usando (escolheu na janela do computador)
    const t = new Date(e?.start), secs = Math.round(+e?.secs);
    if (isNaN(t) || t > now + 300000 || t < now - 60 * 86400000 || !(secs >= 1 && secs <= 86400)) continue; // ignora trecho estranho
    rows.push([l.id, l.family_id, kid, dayOf(t), t.toISOString().slice(0, 19).replace('T', ' '), secs,
      String(e.app || '?').slice(0, 80), String(e.title || '').slice(0, 200)]);
  }
  // o mesmo trecho chega de novo enquanto continua aberto: atualiza a duração sem duplicar
  if (rows.length) await pool.query(`INSERT INTO pc_events (pc_id,family_id,kid_id,day,started_at,secs,app,title) VALUES ?
    ON DUPLICATE KEY UPDATE kid_id=VALUES(kid_id), secs=VALUES(secs), app=VALUES(app), title=VALUES(title)`, [rows]);
  await pool.query('UPDATE pc_links SET last_seen=NOW() WHERE id=?', [l.id]);
  res.json({ ok: true, saved: rows.length });
}));

// ---------- Painel dos pais ----------
const admin = express.Router();
const fullOnly = (req, res) => { if (req.actor?.full_access) return true; res.status(403).json({ error: 'Só um responsável com acesso completo pode fazer isso' }); return false; };
const ownKid = async (req, id) => (await pool.query('SELECT id,name FROM kids WHERE id=? AND family_id=? AND active=1', [id, req.fid]))[0][0];

admin.get('/', wrap(async (req, res) => {
  const [rows] = await pool.query(`SELECT l.id,l.kid_id,l.label,l.ask,l.created_at,TIMESTAMPDIFF(SECOND,l.last_seen,NOW()) ago,k.name kid FROM pc_links l LEFT JOIN kids k ON k.id=l.kid_id
    WHERE l.family_id=? ORDER BY l.id`, [req.fid]);
  res.json(rows);
}));
// Liga um computador: devolve o arquivo "GameTask-PC.cmd" com a chave dentro (a chave só existe nele)
admin.post('/', wrap(async (req, res) => {
  if (!fullOnly(req, res)) return;
  const kid = req.body.kid_id ? await ownKid(req, +req.body.kid_id) : (await kidsOf(req.fid))[0];
  if (!kid) return res.status(400).json({ error: 'Cadastre um filho primeiro' });
  const label = String(req.body.label || 'Computador da família').trim().slice(0, 60);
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
  const ask = req.body.ask === undefined ? null : ['ask', 'kid', 'off'].includes(req.body.ask) ? req.body.ask : '';
  if (ask === '') return res.status(400).json({ error: 'Opção inválida' });
  const [r] = await pool.query('UPDATE pc_links SET kid_id=COALESCE(?,kid_id), label=COALESCE(?,label), ask=COALESCE(?,ask) WHERE id=? AND family_id=?', [kid?.id || null, label, ask, +req.params.id, req.fid]);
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
// Libera o computador para um filho por N minutos, somando ao que ainda falta (0 = tira o tempo).
// A janela "Quem vai usar?" que estiver aberta no computador abre sozinha para ele.
admin.post('/release', wrap(async (req, res) => {
  const kid = await ownKid(req, +req.body.kid_id);
  if (!kid) return res.status(404).json({ error: 'Filho não encontrado' });
  const m = Math.max(0, Math.min(720, Math.round(+req.body.minutes || 0)));
  if (m) await pool.query('UPDATE kids SET pc_until=DATE_ADD(GREATEST(COALESCE(pc_until,NOW()),NOW()), INTERVAL ? MINUTE) WHERE id=?', [m, kid.id]);
  else await pool.query('UPDATE kids SET pc_until=NULL WHERE id=?', [kid.id]);
  if (m) await pool.query('UPDATE pc_links SET open_kid=?, open_at=NOW() WHERE family_id=?', [kid.id, req.fid]);
  const [[k]] = await pool.query('SELECT GREATEST(0,COALESCE(TIMESTAMPDIFF(SECOND,NOW(),pc_until),0)) pc_left FROM kids WHERE id=?', [kid.id]);
  res.json({ left: +k.pc_left });
}));
// Abre o computador para o responsável pelo celular (a janela "Quem vai usar?" fecha sozinha em até 10 s)
admin.post('/open', wrap(async (req, res) => {
  const [r] = await pool.query('UPDATE pc_links SET open_kid=0, open_at=NOW() WHERE family_id=?', [req.fid]);
  res.json({ ok: true, n: r.affectedRows });
}));
// Filhos só usam o computador com tempo liberado (ligado/desligado)
admin.get('/limit', wrap(async (req, res) => {
  const [[f]] = await pool.query('SELECT pc_limit FROM families WHERE id=?', [req.fid]);
  res.json({ on: !!f?.pc_limit });
}));
admin.put('/limit', wrap(async (req, res) => {
  if (!fullOnly(req, res)) return;
  await pool.query('UPDATE families SET pc_limit=? WHERE id=?', [req.body.on ? 1 : 0, req.fid]);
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
  const [[seen]] = await pool.query('SELECT MIN(TIMESTAMPDIFF(SECOND,last_seen,NOW())) ago FROM pc_links WHERE family_id=?', [req.fid]);
  const [[lk]] = await pool.query('SELECT GREATEST(0,COALESCE(TIMESTAMPDIFF(SECOND,NOW(),k.pc_until),0)) pc_left, f.pc_limit FROM kids k JOIN families f ON f.id=k.family_id WHERE k.id=?', [kid.id]);
  res.json({ day: d, q, total, top: [...by.values()].sort((a, b) => b.secs - a.secs).slice(0, 8), events, ago: seen?.ago ?? null, left: +lk.pc_left, limit: !!lk.pc_limit });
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
  const [[l]] = await pool.query('SELECT COUNT(*) n, MIN(TIMESTAMPDIFF(SECOND,last_seen,NOW())) ago FROM pc_links WHERE family_id=?', [fid]);
  const out = {};
  if (!l.n) return out; // computador desligado: o card não mostra nada
  for (const x of s) out[x.kid_id] = { secs: +x.secs, ago: l.ago };
  return out;
}

module.exports = { device, admin, todayByKid, kindOf, cleanTitle };
