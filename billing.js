// Assinaturas: período de teste, acesso e pagamento pelo Mercado Pago (Checkout Pro: Pix, cartão e boleto).
// Cada pagamento aprovado estende `families.paid_until` em 1 mês (mensal) ou 1 ano (anual).
const router = require('express').Router();
const { pool, settings } = require('./db');
const { today, sweep } = require('./util');

const OWNERS = (process.env.OWNER_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const isOwner = (f) => !!f && OWNERS.includes(String(f.email).toLowerCase());
const MP = process.env.MP_API || 'https://api.mercadopago.com';
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const members = require('./members');
const mail = require('./mail');
const mpToken = () => process.env.MP_ACCESS_TOKEN || '';
// Public Key (não é segredo): liga o cartão dentro do app (Card Payment Brick)
const cardKey = () => (mpToken() && process.env.MP_PUBLIC_KEY) || null;
const appUrl = () => (process.env.APP_URL || '').replace(/\/$/, '');

// datas 'YYYY-MM-DD' em UTC puro (sem fuso)
const D = (s) => new Date(s + 'T00:00:00Z');
const iso = (d) => d.toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((D(b) - D(a)) / 864e5);
function addPeriod(start, plan, sign = 1) {
  const d = D(start);
  if (plan === 'monthly') d.setUTCMonth(d.getUTCMonth() + sign); else d.setUTCFullYear(d.getUTCFullYear() + sign);
  return iso(d);
}
const PLANS = ['monthly', 'annual', 'plus'];
const PLAN_TITLE = { monthly: 'mensal', annual: 'anual', plus: 'Plus (anual)' };

// `plus`: avisos no celular/tablet. Vêm no plano anual (e no antigo Plus, que saiu da venda). O teste grátis inclui tudo.
function access(f) {
  const t = today();
  if (isOwner(f)) return { status: 'owner', active: true, owner: true, plus: true };
  if (f.plan === 'free') return { status: 'free', active: true, plus: true };
  if (f.paid_until && f.paid_until >= t) return { status: 'paid', active: true, plan: f.plan, plus: f.plan === 'plus' || f.plan === 'annual', until: f.paid_until, days_left: daysBetween(t, f.paid_until) };
  if (f.trial_ends && f.trial_ends >= t) return { status: 'trial', active: true, plus: true, until: f.trial_ends, days_left: daysBetween(t, f.trial_ends) };
  return { status: 'expired', active: false, plus: false, plan: f.plan, until: f.paid_until || f.trial_ends };
}

async function prices() {
  const s = await settings();
  return { monthly: +s.price_monthly, annual: +s.price_annual, plus: +s.price_plus, trial_days: +s.trial_days, guarantee_days: +s.guarantee_days || 0 };
}

// Bloqueia o app quando o teste/assinatura acabou (o próprio cadastro, a assinatura e o logout seguem livres)
const seen = new Map();
async function needActive(req, res, next) {
  try {
    const [[f]] = await pool.query('SELECT id,email,plan,paid_until,trial_ends FROM families WHERE id=?', [req.fid]);
    if (!f) { req.session = null; return res.status(401).json({ error: 'Faça login da família' }); }
    const t = today();
    if (seen.get(f.id) !== t) { seen.set(f.id, t); pool.query('UPDATE families SET last_seen=? WHERE id=?', [t, f.id]).catch(() => {}); }
    req.family = f;
    if (!access(f).active) return res.status(402).json({ error: 'O período de uso terminou. Assine para continuar.', code: 'expired' });
    next();
  } catch (e) { console.error(e); res.status(500).json({ error: 'Erro interno' }); }
}

async function mp(method, path, body, headers = {}) {
  const r = await fetch(MP + path, {
    method, headers: { authorization: `Bearer ${mpToken()}`, 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.message || `Mercado Pago ${r.status}`), { mp: d, mpStatus: r.status });
  return d;
}

// Confere um pagamento direto na API do Mercado Pago (nunca confia no corpo do webhook) e aplica se aprovado.
async function syncPayment(mpId) {
  const p = await mp('GET', `/v1/payments/${encodeURIComponent(mpId)}`);
  const rowId = +p.external_reference;
  if (!rowId) return null;
  const c = await pool.getConnection();
  let fresh = false;
  try {
    await c.beginTransaction();
    const [[row]] = await c.query('SELECT * FROM payments WHERE id=? FOR UPDATE', [rowId]);
    if (!row) { await c.rollback(); return null; }
    const amountOk = Math.abs(+p.transaction_amount - +row.amount) < 0.01 && p.currency_id === 'BRL';
    if (row.status === 'approved') { await c.commit(); return row; }
    if (p.status === 'approved' && amountOk) {
      fresh = true;
      const [[f]] = await c.query('SELECT paid_until,trial_ends FROM families WHERE id=? FOR UPDATE', [row.family_id]);
      // o período pago começa depois do que já está garantido (dias grátis ou pagos não se perdem)
      const start = [today(), f.paid_until, f.trial_ends].filter(Boolean).sort().at(-1);
      const end = addPeriod(start, row.plan);
      await c.query('UPDATE families SET paid_until=?, plan=? WHERE id=?', [end, row.plan, row.family_id]);
      await c.query("UPDATE payments SET status='approved', paid_at=NOW(), period_end=?, method=?, mp_payment_id=? WHERE id=?",
        [end, p.payment_method_id || null, String(p.id), row.id]);
      if (row.coupon) await c.query('UPDATE coupons SET uses=uses+1 WHERE code=?', [row.coupon]);
    } else {
      await c.query('UPDATE payments SET status=?, method=?, mp_payment_id=? WHERE id=?',
        [amountOk ? p.status : 'invalid', p.payment_method_id || null, String(p.id), row.id]);
    }
    await c.commit();
    if (fresh) finishSignup(row.family_id).catch(e => console.error('e-mail', e.message));
    const [[out]] = await pool.query('SELECT * FROM payments WHERE id=?', [row.id]);
    return out;
  } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
}

// Pagou pela página de vendas e ainda não tem senha: manda o link para finalizar (vale mesmo se o pagamento voltar em outro aparelho)
async function finishSignup(fid) {
  const [[f]] = await pool.query('SELECT name,email,setup_pending FROM families WHERE id=?', [fid]);
  if (f?.setup_pending) await mail.sendFinalizeMail(f.email, f.name, await mail.createResetLink(null, fid, 72, null, 'finalizar'));
}

// Traduz a recusa do Mercado Pago em algo que dê para agir (o texto original vai para o log do servidor)
function mpReason(e) {
  const why = e.mp?.cause?.[0]?.description || e.mp?.message || '';
  if (/live credentials/i.test(why)) return 'O Mercado Pago ainda não liberou esta forma de pagamento na sua conta. Tente "Cartão ou boleto", que também aceita Pix.';
  if (e.mpStatus === 401 || e.mpStatus === 403) return 'O Mercado Pago não aceitou a chave (MP_ACCESS_TOKEN). Use o Access Token de produção da aplicação Checkout Pro.' + (why ? ' (' + why + ')' : '');
  return 'O Mercado Pago recusou a operação' + (why ? ': ' + why : '') + '. Tente de novo.';
}

const wrap = (fn) => (req, res) => fn(req, res).catch(e => {
  if (!e.status) console.error(e.mp || e);
  res.status(e.status || 500).json({ error: e.mp ? mpReason(e) : e.status ? e.message : 'Erro interno' });
});
const bad = (m) => { throw Object.assign(new Error(m), { status: 400 }); };

// ---------- Cupons de desconto (criados no painel do dono) ----------
const cleanCode = (c) => String(c || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 30);
// Cupom válido ou erro explicando. Com fid, a mesma família não usa o mesmo cupom duas vezes.
async function findCoupon(codeIn, fid) {
  const code = cleanCode(codeIn);
  if (!code) bad('Digite o código do cupom');
  const [[c]] = await pool.query('SELECT * FROM coupons WHERE code=?', [code]);
  if (!c || !c.active) bad('Cupom inválido');
  if (c.expires && c.expires < today()) bad('Este cupom venceu');
  if (c.max_uses && c.uses >= c.max_uses) bad('Este cupom já foi usado o máximo de vezes');
  if (fid) {
    const [[u]] = await pool.query("SELECT 1 x FROM payments WHERE family_id=? AND coupon=? AND status='approved' LIMIT 1", [fid, c.code]);
    if (u) bad('Você já usou este cupom');
  }
  return c;
}
// Preço do plano com o cupom (se houver). O valor sai sempre daqui, nunca do navegador.
async function priceFor(plan, code, fid) {
  const full = (await prices())[plan];
  const c = code ? await findCoupon(code, fid) : null;
  return { full, amount: c ? Math.round(full * (100 - c.percent)) / 100 : full, coupon: c?.code || null, percent: c?.percent || 0 };
}
const needPay = (p) => { if (!(p.amount > 0)) bad('Com este cupom o plano sai de graça: toque em "Ativar grátis".'); };
const needSession = (req, res, next) => req.session?.fid ? (req.fid = req.session.fid, next()) : res.status(401).json({ error: 'Faça login da família' });

router.get('/status', needSession, wrap(async (req, res) => {
  const [[f]] = await pool.query('SELECT id,email,plan,paid_until,trial_ends FROM families WHERE id=?', [req.fid]);
  if (!f) return res.status(401).json({ error: 'Faça login da família' });
  const [hist] = await pool.query("SELECT id,plan,amount,status,method,period_end,created_at,paid_at FROM payments WHERE family_id=? AND status<>'pending' ORDER BY id DESC LIMIT 12", [f.id]);
  res.json({ access: access(f), prices: await prices(), enabled: !!mpToken(), card: cardKey(), email: f.email, payments: hist, guarantee: await guaranteeFor(f.id) });
}));

async function startCheckout(req, fid, planIn) {
  const plan = PLANS.includes(planIn) ? planIn : 'annual';
  const pc = await priceFor(plan, req.body.coupon, fid); needPay(pc);
  const amount = pc.amount;
  const [[f]] = await pool.query('SELECT email,name FROM families WHERE id=?', [fid]);
  const [r] = await pool.query('INSERT INTO payments (family_id,plan,amount,coupon) VALUES (?,?,?,?)', [fid, plan, amount, pc.coupon]);
  const base = appUrl() || `${req.protocol}://${req.get('host')}`;
  const https = base.startsWith('https://');
  const back = `${base}/app?pagamento=${r.insertId}`;
  const pref = await mp('POST', '/checkout/preferences', {
    items: [{ id: `gametask-${plan}`, title: `GameTask: plano ${PLAN_TITLE[plan]}`, description: f.name, quantity: 1, currency_id: 'BRL', unit_price: amount }],
    payer: { email: f.email },
    external_reference: String(r.insertId),
    back_urls: { success: back, pending: back, failure: back },
    ...(https ? { auto_return: 'approved', notification_url: `${base}/api/billing/webhook` } : {}),
    statement_descriptor: 'GAMETASK',
  });
  return pref.init_point;
}
const noMp = (res) => res.status(503).json({ error: 'O pagamento on-line ainda não foi ativado. Fale com o suporte.' });

router.post('/checkout', needSession, wrap(async (req, res) => {
  if (!mpToken()) return noMp(res);
  res.json({ url: await startCheckout(req, req.fid, req.body.plan) });
}));

// Pix dentro do app (Checkout Transparente): gera o QR Code e o "copia e cola"; o app consulta até cair (e o webhook também confirma)
async function startPix(req, fid, planIn) {
  const plan = PLANS.includes(planIn) ? planIn : 'annual';
  const pc = await priceFor(plan, req.body.coupon, fid); needPay(pc);
  const amount = pc.amount;
  const [[f]] = await pool.query('SELECT email,name FROM families WHERE id=?', [fid]);
  const [r] = await pool.query('INSERT INTO payments (family_id,plan,amount,method,coupon) VALUES (?,?,?,?,?)', [fid, plan, amount, 'pix', pc.coupon]);
  const base = appUrl() || `${req.protocol}://${req.get('host')}`;
  const pay = await mp('POST', '/v1/payments', {
    transaction_amount: amount, description: `GameTask: plano ${PLAN_TITLE[plan]}`, payment_method_id: 'pix',
    payer: { email: f.email, first_name: String(f.name).slice(0, 40) }, external_reference: String(r.insertId),
    ...(base.startsWith('https://') ? { notification_url: `${base}/api/billing/webhook` } : {}),
  }, { 'X-Idempotency-Key': `gt-pix-${r.insertId}-${crypto.randomBytes(4).toString('hex')}` });
  const td = pay.point_of_interaction?.transaction_data;
  if (!td?.qr_code) throw Object.assign(new Error('Pix sem QR Code'), { mp: { message: 'O Mercado Pago não devolveu o QR Code do Pix.' }, mpStatus: 502 });
  await pool.query('UPDATE payments SET mp_payment_id=? WHERE id=?', [String(pay.id), r.insertId]);
  return { ref: r.insertId, amount, plan, code: td.qr_code, qr: td.qr_code_base64 || null };
}

// Se o Pix pela API for recusado por permissão (aplicação sem a API de pagamentos liberada em produção),
// cai para a página do Mercado Pago, que também aceita Pix.
const denied = (e) => e.mpStatus === 401 || e.mpStatus === 403;
async function pixOrCheckout(req, fid, plan) {
  try { return await startPix(req, fid, plan); } catch (e) {
    if (!denied(e)) throw e;
    console.error('Pix pela API recusado, usando o Checkout Pro:', e.mp?.message || e.message);
    return { url: await startCheckout(req, fid, plan) };
  }
}
router.post('/pix', needSession, wrap(async (req, res) => {
  if (!mpToken()) return noMp(res);
  res.json(await pixOrCheckout(req, req.fid, req.body.plan));
}));
// O app pergunta a cada poucos segundos se o Pix já caiu
router.get('/pix/:ref', needSession, wrap(async (req, res) => {
  const [[row]] = await pool.query('SELECT id,status,mp_payment_id FROM payments WHERE id=? AND family_id=?', [+req.params.ref, req.fid]);
  if (!row) return res.status(404).json({ error: 'Pagamento não encontrado' });
  let status = row.status;
  if (status !== 'approved' && row.mp_payment_id) status = (await syncPayment(row.mp_payment_id).catch(e => (console.error(e.mp || e), row)))?.status || status;
  res.json({ status });
}));

// Cartão dentro do app: o formulário do Mercado Pago (Brick) gera um token do cartão no navegador;
// aqui só cobramos com esse token. O valor vem sempre do nosso preço, nunca do navegador.
const CARD_MSG = {
  cc_rejected_insufficient_amount: 'Saldo ou limite insuficiente. Tente outro cartão ou o Pix.',
  cc_rejected_bad_filled_security_code: 'O código de segurança (CVV) está errado.',
  cc_rejected_bad_filled_date: 'A data de validade está errada.',
  cc_rejected_bad_filled_card_number: 'O número do cartão está errado.',
  cc_rejected_bad_filled_other: 'Confira os dados do cartão.',
  cc_rejected_call_for_authorize: 'O banco pediu para autorizar este pagamento. Ligue para o banco e tente de novo.',
  cc_rejected_card_disabled: 'Este cartão está bloqueado. Ligue para o banco para ativá-lo.',
  cc_rejected_duplicated_payment: 'Este pagamento já foi feito. Se o valor saiu, o acesso já está liberado.',
  cc_rejected_high_risk: 'O pagamento foi recusado por segurança. Tente outro cartão ou o Pix.',
  cc_rejected_max_attempts: 'Muitas tentativas com este cartão. Use outro cartão ou o Pix.',
};
async function startCard(req, fid, planIn) {
  const b = req.body, plan = PLANS.includes(planIn) ? planIn : 'annual';
  if (!b.token || !b.payment_method_id) throw Object.assign(new Error('cartão'), { mp: { message: 'Faltam os dados do cartão.' }, mpStatus: 400 });
  const pc = await priceFor(plan, req.body.coupon, fid); needPay(pc);
  const amount = pc.amount;
  const [[f]] = await pool.query('SELECT email FROM families WHERE id=?', [fid]);
  const [r] = await pool.query('INSERT INTO payments (family_id,plan,amount,coupon) VALUES (?,?,?,?)', [fid, plan, amount, pc.coupon]);
  const base = appUrl() || `${req.protocol}://${req.get('host')}`;
  const id = b.payer?.identification;
  const pay = await mp('POST', '/v1/payments', {
    transaction_amount: amount, token: String(b.token), description: `GameTask: plano ${PLAN_TITLE[plan]}`,
    installments: Math.max(1, Math.min(12, +b.installments || 1)), payment_method_id: String(b.payment_method_id),
    ...(b.issuer_id ? { issuer_id: String(b.issuer_id) } : {}),
    payer: { email: String(b.payer?.email || f.email), ...(id?.number ? { identification: { type: String(id.type || 'CPF'), number: String(id.number) } } : {}) },
    external_reference: String(r.insertId), statement_descriptor: 'GAMETASK',
    ...(base.startsWith('https://') ? { notification_url: `${base}/api/billing/webhook` } : {}),
  }, { 'X-Idempotency-Key': `gt-card-${r.insertId}` });
  await pool.query('UPDATE payments SET mp_payment_id=?, method=? WHERE id=?', [String(pay.id), pay.payment_method_id || null, r.insertId]);
  const row = await syncPayment(pay.id).catch(e => (console.error(e.mp || e), null));
  const status = row?.status === 'approved' ? 'approved' : pay.status;
  const message = status === 'approved' ? null
    : ['in_process', 'pending'].includes(status) ? 'O pagamento está em análise. Avisamos por e-mail assim que for aprovado (costuma levar poucos minutos).'
    : CARD_MSG[pay.status_detail] || 'O cartão foi recusado. Tente outro cartão ou o Pix.';
  return { ref: r.insertId, status, message };
}
router.post('/card', needSession, wrap(async (req, res) => {
  if (!cardKey()) return noMp(res);
  res.json(await startCard(req, req.fid, req.body.plan));
}));
router.post('/guest-card', wrap(async (req, res) => {
  if (!cardKey()) return noMp(res);
  const fid = await guestFamily(req, res); if (!fid) return;
  res.json(await startCard(req, fid, req.body.plan));
}));

// Carrinho da página de vendas: quem ainda não tem conta paga primeiro e cria a senha e o PIN depois.
// A família nasce "pendente" (senha aleatória) e a sessão deste aparelho fica ligada a ela para finalizar depois de pagar.
// Quem volta a tentar com o mesmo e-mail (QR vencido, trocou de forma de pagar) reaproveita o cadastro ainda sem pagamento.
const tries = sweep(new Map());
async function guestFamily(req, res) {
  const hits = (tries.get(req.ip) || []).filter(t => Date.now() - t < 3600e3);
  if (hits.length >= 15) { res.status(429).json({ error: 'Muitas tentativas. Tente de novo em alguns minutos.' }); return null; }
  tries.set(req.ip, [...hits, Date.now()]);
  if (!mpToken() && !req.path.endsWith('-free')) { noMp(res); return null; }
  // só o e-mail é obrigatório: o nome da família é escolhido depois do pagamento
  const email = String(req.body.email || '').toLowerCase().trim(), name = String(req.body.name || '').trim().slice(0, 80);
  if (!/^\S+@\S+\.\S+$/.test(email)) { res.status(400).json({ error: 'Digite um e-mail válido' }); return null; }
  const exists = () => res.status(409).json({ error: 'Este e-mail já tem conta. Entre e escolha o plano em "Ver planos".', code: 'exists' });
  const [[old]] = await pool.query('SELECT id,setup_pending FROM families WHERE email=?', [email]);
  let fid, mid;
  if (old) {
    if (!old.setup_pending) { exists(); return null; }
    // Só o aparelho que abriu o cadastro retoma. Outro aparelho (ou outra pessoa) usa o link enviado ao e-mail.
    if (req.session?.fid !== old.id) { res.status(409).json({ error: 'Já existe uma compra em andamento com este e-mail. Toque em "Esqueci a senha" na tela de entrada para receber o link e continuar.', code: 'exists' }); return null; }
    const [[paid]] = await pool.query("SELECT 1 x FROM payments WHERE family_id=? AND status='approved' LIMIT 1", [old.id]);
    if (paid) { res.status(409).json({ error: 'O pagamento deste e-mail já foi confirmado. Toque em "Esqueci a senha" na tela de entrada para criar o acesso.', code: 'exists' }); return null; }
    if (name) await pool.query('UPDATE families SET name=? WHERE id=?', [name, old.id]);
    fid = old.id; mid = await members.principalId(fid);
  } else {
    if (await members.emailTaken(email)) { exists(); return null; }
    const trial = +(await settings()).trial_days || -1; // sem teste: vence ontem
    const junk = () => bcrypt.hash(crypto.randomBytes(24).toString('hex'), 4);
    const [f] = await pool.query('INSERT INTO families (name,email,password_hash,parent_pin_hash,trial_ends,setup_pending) VALUES (?,?,?,?,DATE_ADD(CURDATE(), INTERVAL ? DAY),1)', [name || 'Minha família', email, await junk(), await junk(), trial]);
    const [m] = await pool.query("INSERT INTO members (family_id,name,role,full_access,principal,pin_hash) VALUES (?,'Responsável','Responsável',1,1,?)", [f.insertId, await junk()]);
    fid = f.insertId; mid = m.insertId;
  }
  req.session = { fid, mid, actor: mid, parentUntil: Date.now() + 30 * 60000 };
  return fid;
}
router.post('/guest-checkout', wrap(async (req, res) => {
  const fid = await guestFamily(req, res); if (!fid) return;
  res.json({ url: await startCheckout(req, fid, req.body.plan) });
}));
router.post('/guest-pix', wrap(async (req, res) => {
  const fid = await guestFamily(req, res); if (!fid) return;
  res.json(await pixOrCheckout(req, fid, req.body.plan));
}));

// Confere o cupom digitado no carrinho ou na tela de planos
const cupTries = sweep(new Map());
router.post('/coupon', wrap(async (req, res) => {
  const hits = (cupTries.get(req.ip) || []).filter(t => Date.now() - t < 3600e3);
  if (hits.length >= 30) return res.status(429).json({ error: 'Muitas tentativas. Tente de novo mais tarde.' });
  cupTries.set(req.ip, [...hits, Date.now()]);
  const c = await findCoupon(req.body.code, req.session?.fid);
  res.json({ code: c.code, percent: c.percent });
}));
// Cupom de 100%: libera o plano sem passar pelo Mercado Pago
async function grantFree(req, fid, planIn) {
  const plan = PLANS.includes(planIn) ? planIn : 'annual';
  const pc = await priceFor(plan, req.body.coupon, fid);
  if (!pc.coupon || pc.amount > 0) bad('Este cupom não dá 100% de desconto');
  const c = await pool.getConnection();
  let end;
  try {
    await c.beginTransaction();
    const [[f]] = await c.query('SELECT paid_until,trial_ends FROM families WHERE id=? FOR UPDATE', [fid]);
    const start = [today(), f.paid_until, f.trial_ends].filter(Boolean).sort().at(-1);
    end = addPeriod(start, plan);
    // O uso é reservado primeiro e só passa se ainda houver vaga: dois pedidos juntos não furam o limite.
    const [use] = await c.query('UPDATE coupons SET uses=uses+1 WHERE code=? AND (max_uses IS NULL OR max_uses=0 OR uses<max_uses)', [pc.coupon]);
    if (!use.affectedRows) bad('Este cupom já foi usado o máximo de vezes');
    await c.query('UPDATE families SET paid_until=?, plan=? WHERE id=?', [end, plan, fid]);
    await c.query("INSERT INTO payments (family_id,plan,amount,status,method,coupon,period_end,paid_at) VALUES (?,?,0,'approved','cupom',?,?,NOW())", [fid, plan, pc.coupon, end]);
    await c.commit();
  } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
  finishSignup(fid).catch(e => console.error('e-mail', e.message));
  return { status: 'approved', period_end: end };
}
router.post('/free', needSession, wrap(async (req, res) => res.json(await grantFree(req, req.fid, req.body.plan))));
router.post('/guest-free', wrap(async (req, res) => {
  await findCoupon(req.body.coupon); // confere antes de criar o cadastro
  const fid = await guestFamily(req, res); if (!fid) return;
  res.json(await grantFree(req, fid, req.body.plan));
}));

// ---------- Garantia: devolve o dinheiro sem perguntar o motivo ----------
// Vale para a PRIMEIRA compra paga da família, até N dias depois do pagamento (N = guarantee_days, no painel do dono).
async function guaranteeFor(fid) {
  const days = +(await settings()).guarantee_days || 0;
  if (!days) return null;
  const [[p]] = await pool.query(
    `SELECT id,plan,amount,status,mp_payment_id,DATE_FORMAT(DATE_ADD(DATE(paid_at), INTERVAL ? DAY),'%Y-%m-%d') until
     FROM payments WHERE family_id=? AND amount>0 AND status IN ('approved','refunded') ORDER BY id LIMIT 1`, [days, fid]);
  if (!p || p.status !== 'approved' || !p.mp_payment_id || !p.until || p.until < today()) return null;
  return { ref: p.id, until: p.until, amount: +p.amount, plan: p.plan, days };
}
router.post('/refund', needSession, wrap(async (req, res) => {
  const g = await guaranteeFor(req.fid);
  if (!g) bad('Esta compra não está mais no prazo da garantia');
  const [[p]] = await pool.query('SELECT * FROM payments WHERE id=?', [g.ref]);
  await mp('POST', `/v1/payments/${encodeURIComponent(p.mp_payment_id)}/refunds`, {}, { 'X-Idempotency-Key': `gt-refund-${p.id}` });
  const c = await pool.getConnection();
  try {
    await c.beginTransaction();
    const [[f]] = await c.query('SELECT paid_until,trial_ends FROM families WHERE id=? FOR UPDATE', [req.fid]);
    // tira do acesso o período que esta compra tinha somado
    const back = f.paid_until ? addPeriod(f.paid_until, p.plan, -1) : null;
    await c.query('UPDATE families SET paid_until=? WHERE id=?', [back && back > today() && back > (f.trial_ends || '') ? back : null, req.fid]);
    await c.query("UPDATE payments SET status='refunded' WHERE id=?", [p.id]);
    await c.commit();
  } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
  res.json({ ok: true, amount: g.amount });
}));

// Volta do checkout: confere na hora, sem esperar o webhook
router.get('/return', needSession, wrap(async (req, res) => {
  const mpId = req.query.payment_id;
  if (mpId && mpId !== 'null') await syncPayment(mpId).catch(e => console.error(e.mp || e));
  const [[row]] = await pool.query('SELECT status,plan,period_end FROM payments WHERE id=? AND family_id=?', [req.query.ref, req.fid]);
  res.json({ payment: row || null });
}));

// Notificação do Mercado Pago (pública). O id é reconferido na API com o nosso token.
router.post('/webhook', (req, res) => {
  const type = req.query.type || req.query.topic || req.body?.type;
  const id = req.query['data.id'] || req.body?.data?.id || (type === 'payment' ? req.query.id : null);
  res.sendStatus(200);
  if (type === 'payment' && id && mpToken()) syncPayment(id).catch(e => console.error('webhook', e.mp || e.message));
});

module.exports = { router, access, isOwner, needActive, prices, addPeriod, cardKey };
