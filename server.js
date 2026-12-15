const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PI_API = 'https://api.minepi.com/v2';
const API_KEY = process.env.PI_API_KEY;
const WALLET_SECRET = process.env.PI_WALLET_SECRET; // الـ seed بتاع محفظة التطبيق (S...)
const VALIDATION_KEY = process.env.PI_VALIDATION_KEY;
const PORT = process.env.PORT || 3000;

const AMOUNT = 1;              // 1 Pi
const MAX_RECEIVE_PER_USER = 1; // كل مستخدم يستلم مرة واحدة بس

if (!API_KEY) console.warn('تحذير: PI_API_KEY غير مضبوط');
if (!VALIDATION_KEY) console.warn('تحذير: PI_VALIDATION_KEY غير مضبوط');
if (!WALLET_SECRET) console.warn('تحذير: PI_WALLET_SECRET غير مضبوط — الإرسال (A2U) مش هيشتغل');

// SDK الرسمي بتاع Pi للإرسال (App-to-User)
let pi = null;
try {
  const mod = require('pi-backend');
  const PiNetwork = mod.default || mod;
  if (API_KEY && WALLET_SECRET) pi = new PiNetwork(API_KEY, WALLET_SECRET);
} catch (e) {
  console.warn('pi-backend مش متاح:', e.message);
}

// طلبات لـ Pi Platform API — الأخطاء بتتسجل عندنا ومش بتتبعت للعميل
async function piFetch(p, opts = {}) {
  const r = await fetch(PI_API + p, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Key ${API_KEY}`,
      ...(opts.headers || {}),
    },
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!r.ok) {
    console.error('Pi API', r.status, text);
    const err = new Error('خطأ من Pi');
    err.status = r.status;
    throw err;
  }
  return json;
}

// Pi بيقرا الملف ده للتحقق من ملكية الدومين
app.get('/validation-key.txt', (req, res) => res.type('text/plain').send(VALIDATION_KEY || ''));
app.get('/health', (req, res) => res.json({ ok: true }));

const sessions = new Map(); // token -> { uid, username }
const received = new Map(); // uid -> true (استلم قبل كده)

const auth = (req, res, next) => {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const user = token && sessions.get(token);
  if (!user) return res.status(401).json({ error: 'غير مسجل دخول' });
  req.user = user;
  next();
};

// ===== تسجيل الدخول =====
app.post('/api/signin', async (req, res) => {
  try {
    const accessToken = (req.body || {}).accessToken;
    if (!accessToken) return res.status(400).json({ error: 'accessToken مطلوب' });
    const r = await fetch(`${PI_API}/me`, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!r.ok) return res.status(401).json({ error: 'فشل التحقق من الحساب' });
    const me = await r.json();
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, { uid: me.uid, username: me.username });
    res.json({ token, username: me.username, canReceive: !received.has(me.uid) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'تعذر تسجيل الدخول' });
  }
});

// ===== استلام 1 Pi (المستخدم يدفع للتطبيق) =====
app.post('/api/payments/approve', auth, async (req, res) => {
  try {
    const paymentId = (req.body || {}).paymentId;
    if (!paymentId) return res.status(400).json({ error: 'paymentId مطلوب' });
    const p = await piFetch(`/payments/${paymentId}`);
    if (p.user_uid !== req.user.uid || Number(p.amount) !== AMOUNT) {
      return res.status(400).json({ error: 'بيانات الدفع غير صحيحة' });
    }
    await piFetch(`/payments/${paymentId}/approve`, { method: 'POST' });
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: 'فشل اعتماد الدفع' });
  }
});

app.post('/api/payments/complete', auth, async (req, res) => {
  try {
    const { paymentId, txid } = req.body || {};
    if (!paymentId || !txid) return res.status(400).json({ error: 'paymentId و txid مطلوبين' });
    await piFetch(`/payments/${paymentId}/complete`, {
      method: 'POST',
      body: JSON.stringify({ txid }),
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: 'فشل إكمال الدفع' });
  }
});

// ===== إرسال 1 Pi (التطبيق يدفع للمستخدم — A2U) =====
app.post('/api/send', auth, async (req, res) => {
  if (!pi) return res.status(503).json({ error: 'محفظة التطبيق مش متظبطة' });
  if (received.has(req.user.uid)) return res.status(429).json({ error: 'استلمت الـ Pi خلاص' });
  try {
    const paymentId = await pi.createPayment({
      amount: AMOUNT,
      memo: 'مكافأة من Sigma',
      metadata: { type: 'a2u', uid: req.user.uid },
      uid: req.user.uid,
    });
    const txid = await pi.submitPayment(paymentId);
    await pi.completePayment(paymentId, txid);
    received.set(req.user.uid, true);
    res.json({ ok: true, txid });
  } catch (e) {
    console.error('A2U failed:', e);
    res.status(500).json({ error: 'فشل إرسال Pi' });
  }
});

// ===== تقييم اللعبة =====
const ratings = []; // في الذاكرة — بيتصفّر مع كل نشر

app.post('/api/rate', (req, res) => {
  const stars = Number((req.body || {}).stars);
  if (!(stars >= 1 && stars <= 5)) return res.status(400).json({ error: 'تقييم غير صحيح' });
  ratings.push({ stars, at: Date.now() });
  const avg = ratings.reduce((s, r) => s + r.stars, 0) / ratings.length;
  res.json({ ok: true, avg: Math.round(avg * 10) / 10, count: ratings.length });
});

app.get('/api/rate', (req, res) => {
  if (!ratings.length) return res.json({ avg: 0, count: 0 });
  const avg = ratings.reduce((s, r) => s + r.stars, 0) / ratings.length;
  res.json({ avg: Math.round(avg * 10) / 10, count: ratings.length });
});

app.listen(PORT, () => console.log('Running on port ' + PORT));
