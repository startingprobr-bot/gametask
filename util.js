const TZ = process.env.TZ || 'America/Sao_Paulo';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const dow = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
const r2 = (n) => Math.round(n * 100) / 100;

// A tarefa aparece em `day`?
function taskOnDay(t, day) {
  if (!t.active) return false;
  if (t.type === 'daily') return t.weekdays.includes(String(dow(day)));
  if (t.repeat_weekly) return day >= t.date && dow(day) === dow(t.date);
  if (t.carry) return day >= t.date; // passa para o dia seguinte até ser feita (quem já fez sai em lib.dayTasks)
  return t.date === day;
}
// Dias de teste em palavras: 30 = "1 mês", 90 = "3 meses", 45 = "45 dias"
const trialText = (d) => { d = Math.round(+d) || 0; return d >= 30 && d % 30 === 0 ? (d === 30 ? '1 mês' : `${d / 30} meses`) : `${d} ${d === 1 ? 'dia' : 'dias'}`; };

// Rota async: erro vira 500 em vez de derrubar o pedido.
const wrap = (fn) => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: 'Erro interno' }); });
const sha = (t) => require('crypto').createHash('sha256').update(String(t ?? '')).digest('hex');
const PARENT_MIN = 30; // minutos do painel dos pais aberto

// Listas de tentativas (chave -> horários): apaga de tempos em tempos as chaves paradas há mais de 1 h.
const sweepList = [];
const sweep = (map) => { sweepList.push(map); return map; };
setInterval(() => {
  const old = Date.now() - 3600e3;
  for (const m of sweepList) for (const [k, v] of m) if (!v.length || v[v.length - 1] < old) m.delete(k);
}, 300e3).unref();

module.exports = { today, dow, r2, taskOnDay, trialText, wrap, sha, PARENT_MIN, sweep };
