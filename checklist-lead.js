'use strict';

const CHECKLIST_WHATSAPP_DIGITS = String(
  process.env.CHECKLIST_LEAD_WHATSAPP || '+375291803372'
).replace(/\D/g, '');

const hitsByIp = new Map();
const hitsByPhone = new Map();
const IP_WINDOW_MS = 10 * 60 * 1000;
const IP_MAX = 8;
const PHONE_WINDOW_MS = 2 * 60 * 1000;

function originAllowed(origin) {
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    if (host === 'housetenerife.eu' || host.endsWith('.housetenerife.eu')) return true;
    if (host === '127.0.0.1' || host === 'localhost') return true;
    return false;
  } catch (e) {
    return false;
  }
}

function applyCors(req, res) {
  const origin = String(req.headers.origin || '');
  if (origin && originAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

function tooMany(map, key, windowMs, max) {
  const now = Date.now();
  const recent = (map.get(key) || []).filter((stamp) => now - stamp < windowMs);
  if (recent.length >= max) {
    map.set(key, recent);
    return true;
  }
  recent.push(now);
  map.set(key, recent);
  return false;
}

function cleanName(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function cleanPhone(raw) {
  const text = String(raw || '').trim();
  const digits = text.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return '';
  return `+${digits}`;
}

function buildMessage({ name, phone, language, pageUrl }) {
  return [
    'Чеклист документов · Callao Salvaje',
    `Имя: ${name}`,
    `Телефон: ${phone}`,
    language ? `Язык страницы: ${language}` : '',
    pageUrl ? `Страница: ${pageUrl}` : '',
  ].filter(Boolean).join('\n');
}

function registerChecklistLeadRoutes(app, { sendWhatsApp }) {
  app.options('/api/checklist-lead', (req, res) => {
    applyCors(req, res);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.status(204).end();
  });

  app.post('/api/checklist-lead', async (req, res) => {
    applyCors(req, res);
    const origin = String(req.headers.origin || '');
    if (origin && !originAllowed(origin)) {
      return res.status(403).json({ success: false, message: 'Forbidden origin' });
    }

    if (String(req.body?.company || '').trim()) {
      return res.status(400).json({ success: false, message: 'Invalid request' });
    }

    const name = cleanName(req.body?.name);
    const phone = cleanPhone(req.body?.phone);
    const language = String(req.body?.language || '').trim().slice(0, 8);
    const pageUrl = String(req.body?.pageUrl || '').trim().slice(0, 300);

    if (name.length < 2 || !phone) {
      return res.status(400).json({ success: false, message: 'Name and phone required' });
    }

    const ip = clientIp(req);
    if (tooMany(hitsByIp, ip, IP_WINDOW_MS, IP_MAX)) {
      return res.status(429).json({ success: false, message: 'Too many requests' });
    }
    const phoneHits = (hitsByPhone.get(phone) || []).filter((stamp) => Date.now() - stamp < PHONE_WINDOW_MS);
    if (phoneHits.length) {
      return res.status(429).json({ success: false, message: 'Too many requests' });
    }

    if (!CHECKLIST_WHATSAPP_DIGITS || typeof sendWhatsApp !== 'function') {
      return res.status(503).json({ success: false, message: 'WhatsApp unavailable' });
    }

    try {
      await sendWhatsApp(`${CHECKLIST_WHATSAPP_DIGITS}@c.us`, buildMessage({ name, phone, language, pageUrl }));
      hitsByPhone.set(phone, [Date.now()]);
      console.log(`📋 Checklist lead → WhatsApp ${CHECKLIST_WHATSAPP_DIGITS}: ${phone}`);
      return res.json({ success: true });
    } catch (e) {
      console.warn('⚠️ Checklist lead WhatsApp send failed:', e.message);
      return res.status(503).json({ success: false, message: 'WhatsApp unavailable' });
    }
  });
}

module.exports = { registerChecklistLeadRoutes, cleanName, cleanPhone, buildMessage };
