require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PI_API = 'https://api.minepi.com/v2';
const KEY = process.env.PI_API_KEY;
const VALIDATION_KEY = process.env.PI_VALIDATION_KEY;
const PORT = process.env.PORT || 3000;

if (!KEY) console.warn('تحذير: PI_API_KEY غير مضبوط — الدفع مش هيشتغل');
if (!VALIDATION_KEY) console.warn('تحذير: PI_VALIDATION_KEY غير مضبوط — توثيق الدومين هيفشل');

const piHeaders = { Authorization: `Key ${KEY}`, 'Content-Type': 'application/json' };

// Pi بيقرا الملف ده من جذر الدومين عشان يتأكد إن الدومين بتاعك
app.get('/validation-key.txt', (req, res) => {
  res.type('text/plain').send(VALIDATION_KEY || '');
});

// فحص سريع إن السيرفر شغال
app.get('/health', (req, res) => res.json({ ok: true }));

// تخزين مؤقت في الذاكرة (بيتصفّر مع كل نشر — استبدله بقاعدة بيانات لاحقاً)
const users = new Map();
const payments = new Map();

// التحقق من المستخدم عبر توكن Pi
async function verify(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'غير مسجّل' });
  try {
    const r = await fetch(`${PI_API}/me`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return res.status(401).json({ error: 'توكن غير صالح' });
    const me = await r.json();
    if (!users.has(me.uid)) users.set(me.uid, { username: me.username, premium: false });
    req.user = { uid: me.uid, ...users.get(me.uid) };
    next();
  } catch (e) {
    res.status(500).json({ error: 'تعذر التحقق من الحساب' });
  }
}

app.post('/api/signin', verify, (req, res) => res.json(req.user));

// الموافقة على الدفع
app.post('/api/payments/approve', verify, async (req, res) => {
  const { paymentId } = req.body || {};
  if (!paymentId) return res.status(400).json({ error: 'paymentId مطلوب' });
  try {
    const r = await fetch(`${PI_API}/payments/${paymentId}/approve`, { method: 'POST', headers: piHeaders });
    if (!r.ok) return res.status(400).json({ error: await r.text() });
    payments.set(paymentId, { uid: req.user.uid, status: 'approved' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'فشل اعتماد الدفع' });
  }
});

// إكمال الدفع بعد التأكيد على البلوكتشين
app.post('/api/payments/complete', verify, async (req, res) => {
  const { paymentId, txid } = req.body || {};
  if (!paymentId || !txid) return res.status(400).json({ error: 'paymentId و txid مطلوبين' });
  try {
    const r = await fetch(`${PI_API}/payments/${paymentId}/complete`, {
      method: 'POST', headers: piHeaders, body: JSON.stringify({ txid })
    });
    if (!r.ok) return res.status(400).json({ error: await r.text() });
    payments.set(paymentId, { uid: req.user.uid, txid, status: 'completed' });
    const u = users.get(req.user.uid);
    if (u) u.premium = true;
    res.json({ ok: true, premium: true });
  } catch (e) {
    res.status(500).json({ error: 'فشل إكمال الدفع' });
  }
});

// دفعة معلّقة من محاولة سابقة
app.post('/api/payments/incomplete', verify, async (req, res) => {
  const payment = (req.body || {}).payment || {};
  const txid = payment.transaction && payment.transaction.txid;
  const id = payment.identifier;
  if (!id) return res.status(400).json({ error: 'payment.identifier مطلوب' });
  try {
    if (txid) {
      await fetch(`${PI_API}/payments/${id}/complete`, {
        method: 'POST', headers: piHeaders, body: JSON.stringify({ txid })
      });
      payments.set(id, { uid: req.user.uid, txid, status: 'completed' });
      const u = users.get(req.user.uid);
      if (u) u.premium = true;
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'فشل إكمال الدفعة المعلّقة' });
  }
});

app.listen(PORT, () => console.log('Running on port ' + PORT));
