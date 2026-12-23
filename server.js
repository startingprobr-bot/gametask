require('dotenv').config();
const express = require('express');
// Erro dentro de uma rota "async" (ex.: o banco demorou ou caiu um instante) NÃO pode derrubar o servidor inteiro.
// No Express 4 esse erro escapa e o Node encerra o processo; o EasyPanel religa, e enquanto isso todo mundo vê
// "Algo deu errado" e lentidão. Aqui o erro vai para o tratador no fim do arquivo, que responde e registra no log.
{
  const Layer = require('express/lib/router/layer');
  const run = Layer.prototype.handle_request;
  Layer.prototype.handle_request = function (req, res, next) {
    if (this.handle.length > 3) return run.call(this, req, res, next);
    try { const r = this.handle(req, res, next); if (r && typeof r.catch === 'function') r.catch(next); } catch (e) { next(e); }
  };
}
process.on('unhandledRejection', (e) => console.error('erro não tratado (servidor continua no ar):', e?.stack || e));
const cookieSession = require('cookie-session');
const bcrypt = require('bcryptjs');
const { wrap, sha, PARENT_MIN, sweep } = require('./util');
const path = require('path');
const fs = require('fs');
const { pool, migrate, ensureDatabase, getSetting } = require('./db');
const billing = require('./billing');
const mail = require('./mail');
const members = require('./members');
const site = require('./site');

const app = express();
const prod = process.env.NODE_ENV === 'production';
app.set('trust proxy', 1);
app.disable('x-powered-by');
// Sem segredo de sessão em produção, qualquer um poderia forjar o login: melhor não subir.
if (prod && !process.env.SESSION_SECRET) { console.error('SESSION_SECRET não configurado. Configure no EasyPanel.'); process.exit(1); }
if (prod && process.env.SESSION_SECRET.length < 24) console.warn('ATENÇÃO: SESSION_SECRET curto. Use pelo menos 24 caracteres aleatórios.');
// Cabeçalhos de proteção: não abrir dentro de site de terceiros, não adivinhar tipo de arquivo, só HTTPS
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()' });
  if (prod) res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});
const json = express.json();
// O webhook do WhatsApp lê o próprio corpo (até 50 MB, com mídia): o limite pequeno daqui não vale para ele.
app.use((req, res, next) => req.path.startsWith('/api/public/wa/') ? next() : json(req, res, next));
app.use(cookieSession({
  name: 'gt', keys: [process.env.SESSION_SECRET || 'dev-secret'],
  maxAge: 365 * 24 * 3600 * 1000, httpOnly: true, sameSite: 'lax', secure: prod,
}));
// Pedido que demorou mais de 1,5 s aparece no log do EasyPanel (para saber se a lentidão vem do servidor/banco)
app.use('/api', (req, res, next) => {
  const t0 = Date.now();
  res.on('finish', () => { const ms = Date.now() - t0; if (ms > 1500) console.warn(`lento ${ms}ms ${req.method} ${req.path.replace(/\d+/g, ':n')} ${res.statusCode}`); });
  next();
});


// Limitador simples de tentativas (senha/PIN)
const fails = sweep(new Map());
const recent = (k) => (fails.get(k) || []).filter(t => Date.now() - t < 60000);
const blocked = (k) => recent(k).length >= 8;
const fail = (k) => fails.set(k, [...recent(k), Date.now()]);

const isParent = (s) => !!(s.parentUntil && s.parentUntil > Date.now());
const parentReq = (req) => isParent(req.session);
const actorId = async (req) => req.session.actor || await members.principalId(req.session.fid);

// ---- Auth da família ----
app.post('/api/auth/register', wrap(async (req, res) => {
  const { name, email, password, pin } = req.body;
  if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email || '')) return res.status(400).json({ error: 'Nome e e-mail válidos são obrigatórios' });
  if ((password || '').length < 6) return res.status(400).json({ error: 'Senha com ao menos 6 caracteres' });
  if (!/^\d{4,8}$/.test(String(pin || ''))) return res.status(400).json({ error: 'PIN do responsável: 4 a 8 números' });
  await members.dropStale(email.toLowerCase());
  if (await members.emailTaken(email.toLowerCase())) return res.status(409).json({ error: 'E-mail já cadastrado' });
  const trial = +(await getSetting('trial_days'));
  const [r] = await pool.query('INSERT INTO families (name,email,password_hash,parent_pin_hash,trial_ends) VALUES (?,?,?,?,DATE_ADD(CURDATE(), INTERVAL ? DAY))', // sem teste: vence ontem
    [name.trim(), email.toLowerCase(), await bcrypt.hash(password, 10), await bcrypt.hash(String(pin), 10), trial > 0 ? trial : -1]);
  const [m] = await pool.query("INSERT INTO members (family_id,name,role,full_access,principal,pin_hash) VALUES (?,?,'Responsável',1,1,?)",
    [r.insertId, String(req.body.my_name || 'Responsável').trim().slice(0, 60) || 'Responsável', await bcrypt.hash(String(pin), 10)]);
  req.session = { fid: r.insertId, mid: m.insertId, actor: m.insertId, parentUntil: Date.now() + PARENT_MIN * 60000 };
  res.json({ ok: true });
}));
app.post('/api/auth/login', wrap(async (req, res) => {
  const k = 'l' + req.ip;
  if (blocked(k)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde 1 minuto.' });
  const email = (req.body.email || '').toLowerCase().trim(), pw = req.body.password || '';
  const [[f]] = await pool.query('SELECT id,password_hash FROM families WHERE email=?', [email]);
  if (f && await bcrypt.compare(pw, f.password_hash)) { req.session = { fid: f.id, mid: await members.principalId(f.id) }; return res.json({ ok: true }); }
  const [[m]] = await pool.query('SELECT id,family_id,password_hash FROM members WHERE email=? AND active=1', [email]);
  if (!m || !await bcrypt.compare(pw, m.password_hash || '')) { fail(k); return res.status(401).json({ error: 'E-mail ou senha incorretos' }); }
  req.session = { fid: m.family_id, mid: m.id };
  res.json({ ok: true });
}));
// Esqueci a senha: resposta sempre igual (não revela se o e-mail existe)
app.post('/api/auth/forgot', wrap(async (req, res) => {
  const k = 'f' + req.ip;
  if (blocked(k)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde 1 minuto.' });
  fail(k);
  const email = String(req.body.email || '').toLowerCase().trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Digite um e-mail válido' });
  const [[f]] = await pool.query('SELECT id,name,setup_pending FROM families WHERE email=?', [email]);
  const [[m]] = f ? [[]] : await pool.query('SELECT m.id,m.family_id,f.name FROM members m JOIN families f ON f.id=m.family_id WHERE m.email=? AND m.active=1', [email]);
  if (f?.setup_pending) mail.sendFinalizeMail(email, f.name, await mail.createResetLink(req, f.id, 72, null, 'finalizar')).catch(e => console.error('e-mail', e.message));
  else if (f) mail.sendResetMail(email, f.name, await mail.createResetLink(req, f.id)).catch(e => console.error('e-mail', e.message));
  else if (m) mail.sendResetMail(email, m.name, await mail.createResetLink(req, m.family_id, 1, m.id)).catch(e => console.error('e-mail', e.message));
  res.json({ ok: true });
}));
app.get('/api/auth/reset/:token', wrap(async (req, res) => res.json({ valid: await mail.peekReset(req.params.token) })));
app.post('/api/auth/reset', wrap(async (req, res) => {
  const k = 'r' + req.ip;
  if (blocked(k)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde 1 minuto.' });
  if ((req.body.password || '').length < 6) return res.status(400).json({ error: 'Senha com ao menos 6 caracteres' });
  const r = await mail.consumeReset(req.body.token);
  if (!r) { fail(k); return res.status(400).json({ error: 'Este link venceu ou já foi usado. Peça um novo.' }); }
  const hash = await bcrypt.hash(req.body.password, 10);
  if (r.member_id) await pool.query('UPDATE members SET password_hash=? WHERE id=? AND family_id=?', [hash, r.member_id, r.family_id]);
  else await pool.query('UPDATE families SET password_hash=? WHERE id=?', [hash, r.family_id]);
  req.session = { fid: r.family_id, mid: r.member_id || await members.principalId(r.family_id) };
  res.json({ ok: true });
}));
app.post('/api/auth/logout', (req, res) => { req.session = null; res.json({ ok: true }); });
app.get('/api/auth/me', wrap(async (req, res) => {
  if (!req.session?.fid) return res.json({ family: null });
  const [[f]] = await pool.query('SELECT name,email,plan,paid_until,trial_ends,onboarded,setup_pending,time_needs_ok,time_by_coins,block_map FROM families WHERE id=?', [req.session.fid]);
  if (!f) { req.session = null; return res.json({ family: null }); }
  const access = billing.access(f), parent = parentReq(req);
  const actor = parent ? members.pub(await members.member(req.session.fid, await actorId(req))) : null;
  const me = members.pub(await members.member(req.session.fid, req.session.mid));
  let blockMap = null; try { blockMap = f.block_map ? JSON.parse(f.block_map) : null; } catch { blockMap = null; }
  res.json({ family: f.name, fid: req.session.fid, timeNeedsOk: !!f.time_needs_ok, timeByCoins: !!f.time_by_coins, blockMap, pending: !!f.setup_pending, parent: parent && !!actor, actor, me, access, owner: !!access.owner && !!actor?.full, onboarded: !!f.onboarded });
}));

const needFamily = (req, res, next) => {
  if (!req.session?.fid) return res.status(401).json({ error: 'Faça login da família' });
  req.fid = req.session.fid; next();
};
app.post('/api/auth/parent', needFamily, wrap(async (req, res) => {
  const k = 'p' + req.fid;
  if (blocked(k)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde 1 minuto.' });
  const pin = String(req.body.pin || '');
  const [ms] = await pool.query('SELECT * FROM members WHERE family_id=? AND active=1 ORDER BY (id=?) DESC, principal DESC', [req.fid, req.session.mid || 0]);
  let m = null;
  for (const x of ms) if (await bcrypt.compare(pin, x.pin_hash)) { m = x; break; }
  if (!m) { fail(k); return res.status(401).json({ error: 'PIN incorreto' }); }
  members.openParent(req, m);
  res.json({ ok: true, name: m.name });
}));
app.post('/api/auth/parent/exit', needFamily, (req, res) => { req.session.parentUntil = 0; res.json({ ok: true }); });
// Lembrar o app dos pais neste aparelho (logo depois do PIN ou da digital): abre direto nas próximas vezes
app.post('/api/auth/parent/device', needFamily, wrap(async (req, res) => {
  if (!isParent(req.session)) return res.status(403).json({ error: 'Digite o PIN primeiro' });
  const mid = req.session.actor || await members.principalId(req.fid);
  const token = require('crypto').randomBytes(32).toString('base64url');
  await pool.query('INSERT INTO parent_devices (family_id,member_id,token_hash) VALUES (?,?,?)', [req.fid, mid, sha(token)]);
  res.json({ token });
}));
// App Android: a digital libera a chave do aparelho; ela abre o painel como o responsável que ativou
app.post('/api/auth/parent/bio', needFamily, wrap(async (req, res) => {
  const k = 'b' + req.fid;
  if (blocked(k)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde 1 minuto.' });
  const [[d]] = await pool.query('SELECT m.* FROM parent_devices d JOIN members m ON m.id=d.member_id AND m.active=1 WHERE d.token_hash=? AND d.family_id=?', [sha(String(req.body.token || '')), req.fid]);
  if (!d) { fail(k); return res.status(401).json({ error: 'Digital desatualizada. Entre com o PIN e ative de novo em Ajustes.' }); }
  members.openParent(req, d);
  res.json({ ok: true, name: d.name });
}));


// Painel aberto: carrega quem abriu (sessões antigas, sem "actor", contam como o responsável principal)
const needParent = (req, res, next) => {
  if (!parentReq(req)) return res.status(403).json({ error: 'Área do responsável' });
  actorId(req)
    .then(id => members.member(req.fid, id))
    .then(m => m ? (req.actor = m, next()) : (req.session.parentUntil = 0, res.status(403).json({ error: 'Área do responsável' })), next);
};
const needFull = (req, res, next) => req.actor?.full_access ? next() : res.status(403).json({ error: 'Só um responsável com acesso completo pode fazer isso' });

const needOwner = (req, res, next) => pool.query('SELECT email FROM families WHERE id=?', [req.fid])
  .then(([[f]]) => billing.isOwner(f) ? next() : res.status(403).json({ error: 'Área do dono do sistema' }), next);

app.get('/api/version', (req, res) => res.set('cache-control', 'no-store').json({ v: VERSION }));
// lista dos arquivos do app com a impressão digital de cada um: o app Android baixa só o que mudou
app.get('/api/web-manifest', (req, res) => res.set('cache-control', 'no-store').json(WEB.manifest));
app.use(site.router); // robots.txt, sitemap.xml, páginas de conteúdo e leads
app.use(require('./whatsapp').router); // mensagens que chegam no WhatsApp (Evolution) com o código das iscas
app.get('/api/public/pricing', wrap(async (req, res) => res.json({ ...await billing.prices(), card: billing.cardKey() })));
app.use('/api/auth', members.auth);
app.post(['/api/billing/checkout', '/api/billing/pix', '/api/billing/card', '/api/billing/free', '/api/billing/refund'], needFamily, needParent, needFull);
app.use('/api/billing', billing.router);
app.use('/api/owner', needFamily, needParent, needFull, needOwner, require('./routes/owner'));
app.use('/api/pc', require('./routes/pc').device); // o computador da criança manda o que usou (chave própria, sem login da família)
app.use('/api/admin', needFamily, billing.needActive, needParent, members.limitDaily, members.admin, require('./routes/admin'));
app.use('/api', needFamily, billing.needActive, require('./routes/kid'));
app.use('/api', needFamily, billing.needActive, require('./routes/calls'));
app.use('/api', (req, res) => res.status(404).json({ error: 'Não encontrado' }));

// Página de vendas em "/" para quem não está logado; o app fica em "/app" (e em "/" para aparelhos já conectados)
const PUB = path.join(__dirname, 'public');
const brl = (n) => n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Versão do app = impressão digital dos arquivos do front. Vai na URL do JS/CSS (fura cache) e o app
// aberto no celular compara com /api/version para se atualizar sozinho depois de um deploy.
const WEB = require('./webbundle').build(PUB); // mesma conta do app Android (arquivos dentro do celular)
const VERSION = WEB.v;
// a página de vendas também precisa furar o cache do CSS, senão o navegador mistura HTML novo com CSS velho
const LANDING_CSS_V = require('crypto').createHash('sha1').update(fs.readFileSync(path.join(PUB, 'css/landing.css'))).digest('hex').slice(0, 10);
const INDEX = WEB.index;
// o app não entra no Google: só a página de vendas e as páginas de conteúdo
const sendApp = (req, res) => res.set({ 'cache-control': 'no-cache', 'x-robots-tag': 'noindex' }).type('html').send(INDEX);
app.get('/', wrap(async (req, res) => {
  if (req.session?.fid) return sendApp(req, res);
  const p = await billing.prices();
  const html = fs.readFileSync(path.join(PUB, 'landing.html'), 'utf8')
    .replaceAll('{{ANUAL}}', brl(p.annual)).replaceAll('{{MENSAL}}', brl(p.monthly))
    .replaceAll('{{ANUAL_MES}}', brl(Math.floor(p.annual / 12 * 100) / 100))
    .replaceAll('{{PLUS_MES}}', brl(Math.floor(p.plus / 12 * 100) / 100)).replaceAll('{{PLUS}}', brl(p.plus))
    .replaceAll('{{ECONOMIA}}', String(Math.max(0, Math.round((1 - p.annual / (p.monthly * 12)) * 100))))
    .replaceAll('{{GARANTIA}}', String(p.guarantee_days)).replaceAll('{{SITE}}', site.site(req))
    .replaceAll('{{ANUAL_NUM}}', (+p.annual).toFixed(2)).replaceAll('{{MENSAL_NUM}}', (+p.monthly).toFixed(2))
    .replace('/css/landing.css"', `/css/landing.css?v=${LANDING_CSS_V}"`);
  res.set('cache-control', 'no-cache').type('html').send(html);
}));
app.get('/app', sendApp);

app.use(express.static(PUB, { index: false }));
app.get('*', sendApp);
// qualquer erro de rota termina aqui: responde em JSON (o app mostra uma frase clara) e o servidor segue no ar
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const st = err?.status || err?.statusCode || 500; // ex.: 413 arquivo grande demais, 400 JSON inválido
  if (st >= 500) console.error(`erro ${req.method} ${req.path}:`, err?.stack || err);
  if (res.headersSent) return;
  res.status(st).json({ error: st === 413 ? 'O arquivo é grande demais.' : st < 500 ? 'Pedido inválido.' : 'O servidor teve um problema agora. Tente de novo.' });
});

const port = process.env.PORT || 3000;
if (require.main === module) {
  (async () => {
    await ensureDatabase();
    await migrate();
    require('./push').start();
    require('./flows').start();
    app.listen(port, '0.0.0.0', () => console.log(`GameTask rodando em http://localhost:${port}`));
  })().catch(e => { console.error('Falha ao iniciar:', e.message); process.exit(1); });
}
module.exports = app;
