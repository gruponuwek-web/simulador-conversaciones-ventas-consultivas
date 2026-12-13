const https = require('https');
const http = require('http');

const crypto = require('crypto');

const API_KEY = process.env.OPENAI_API_KEY;
const PORT = process.env.PORT || 3000;

// ─── Modelo de IA: se cambia en Render > Environment, sin tocar código ───────
const MODEL = (process.env.OPENAI_MODEL || 'gpt-6.1-terra').trim();
// Los modelos nuevos "piensan" antes de contestar. 'none' = contesta directo (rápido y barato, ideal para el simulador).
const REASONING_EFFORT = (process.env.OPENAI_REASONING_EFFORT || 'none').trim();
const IS_LEGACY_MODEL = /^gpt-4/.test(MODEL); // gpt-4o, gpt-4o-mini, gpt-4.1…

// ─── Puerta de entrada: qué páginas pueden usar este servidor ────────────────
// Ej.: ALLOWED_ORIGINS=https://gruponuwek-web.github.io,https://simulador.nuwek.com
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(o => o.trim().replace(/\/$/, '')).filter(Boolean);
if (!ALLOWED_ORIGINS.length) {
  console.warn('⚠️  ALLOWED_ORIGINS vacío: cualquier página puede usar el servidor. Configúralo en Render.');
}

// ─── Clave de admin para borrar / decidir / exportar ─────────────────────────
const ADMIN_KEY = process.env.ADMIN_KEY || '';
if (!ADMIN_KEY) {
  console.warn('⚠️  ADMIN_KEY vacío: reset, final y export quedan abiertos. Configúralo en Render.');
}

// ─── Límites de uso (para que nadie se gaste tu llave de OpenAI) ─────────────
const RATE_PER_MIN = parseInt(process.env.RATE_LIMIT_PER_MIN || '20', 10);   // por persona (IP), por minuto
const DAILY_MAX = parseInt(process.env.DAILY_CHAT_LIMIT || '3000', 10);      // total del servidor, por día
const MAX_OUTPUT_TOKENS = 1500;
const MAX_BODY_BYTES = 200 * 1024; // 200 KB
const MAX_MESSAGES = 60;

const ipHits = new Map(); // ip -> [timestamps]
let dailyCount = 0;
let dailyDay = new Date().toISOString().slice(0, 10);

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  return (fwd ? String(fwd).split(',')[0] : req.socket.remoteAddress || '').trim();
}

function checkRateLimit(req) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dailyDay) { dailyDay = today; dailyCount = 0; }
  if (dailyCount >= DAILY_MAX) return 'Se alcanzó el límite diario del simulador. Intenta mañana.';

  const ip = clientIp(req);
  const now = Date.now();
  const hits = (ipHits.get(ip) || []).filter(t => now - t < 60_000);
  if (hits.length >= RATE_PER_MIN) {
    ipHits.set(ip, hits);
    return 'Demasiados mensajes seguidos. Espera un minuto.';
  }
  hits.push(now);
  ipHits.set(ip, hits);
  dailyCount++;
  return null;
}

// Limpieza para que la memoria no crezca
setInterval(() => {
  const now = Date.now();
  for (const [ip, hits] of ipHits) {
    if (!hits.some(t => now - t < 60_000)) ipHits.delete(ip);
  }
}, 5 * 60_000).unref();

function isAdmin(req) {
  if (!ADMIN_KEY) return true; // sin clave configurada se comporta como antes
  const url = new URL(req.url, 'http://x');
  const given = String(req.headers['x-admin-key'] || url.searchParams.get('key') || '');
  const a = Buffer.from(given);
  const b = Buffer.from(ADMIN_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function buildOpenAIBody(payload, messages, withTemperature) {
  const requested = Number(payload.max_tokens) || 400;
  const maxTokens = Math.max(1, Math.min(MAX_OUTPUT_TOKENS, requested));
  // temperature: 0 = califica igual cada vez (exámenes); si no la mandan, 0.7 como antes (simulador)
  const temperature = typeof payload.temperature === 'number'
    ? Math.max(0, Math.min(1, payload.temperature)) : 0.7;

  const body = { model: MODEL, messages };
  if (IS_LEGACY_MODEL) {
    body.max_tokens = maxTokens;
    body.temperature = temperature;
  } else {
    body.max_completion_tokens = maxTokens;
    if (REASONING_EFFORT) body.reasoning_effort = REASONING_EFFORT;
    if (withTemperature) body.temperature = temperature;
  }
  return JSON.stringify(body);
}

function callOpenAI(data) {
  return new Promise((resolve, reject) => {
    const apiReq = https.request({
      hostname: 'api.openai.com',
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${API_KEY}`,
        'Content-Length': Buffer.byteLength(data)
      },
      timeout: 60_000
    }, apiRes => {
      let responseData = '';
      apiRes.on('data', chunk => responseData += chunk);
      apiRes.on('end', () => {
        try { resolve({ status: apiRes.statusCode, json: JSON.parse(responseData) }); }
        catch (e) { reject(new Error('Parse error')); }
      });
    });
    apiReq.on('timeout', () => apiReq.destroy(new Error('Timeout con OpenAI')));
    apiReq.on('error', reject);
    apiReq.write(data);
    apiReq.end();
  });
}

// ─── Actividad "Filtrar / Setter / Cerrar" — datos en memoria ────────────────
const classifySubmissions = []; // { name, classifications: {concepto: 'filtrar'|'setter'|'cerrar'}, ts }
const classifyFinals = {}; // { concepto: 'filtrar'|'setter'|'cerrar' } — decisión oficial de Carlos

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        reject(new Error('Mensaje demasiado grande'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function sendJSON(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const origin = String(req.headers.origin || '').replace(/\/$/, '');
  const originAllowed = !ALLOWED_ORIGINS.length || !origin || ALLOWED_ORIGINS.includes(origin);
  if (!ALLOWED_ORIGINS.length) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin && originAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Key');

  if (req.method === 'OPTIONS') {
    res.writeHead(originAllowed ? 204 : 403);
    res.end();
    return;
  }

  // Una página que no es tuya no puede usar el servidor
  if (!originAllowed && req.url !== '/health') {
    return sendJSON(res, 403, { error: 'Origen no permitido' });
  }

  const path = req.url.split('?')[0];
  const adminRoutes = ['/api/classify/final', '/api/classify/reset', '/api/classify/export.csv'];
  if (adminRoutes.includes(path) && !isAdmin(req)) {
    return sendJSON(res, 401, { error: 'Clave de admin incorrecta' });
  }

  if (req.method === 'POST' && path === '/api/chat') {
    const limitMsg = checkRateLimit(req);
    if (limitMsg) return sendJSON(res, 429, { error: limitMsg });

    readBody(req).then(async body => {
      let payload;
      try { payload = JSON.parse(body); }
      catch (e) { return sendJSON(res, 400, { error: 'Invalid JSON' }); }

      const messages = [];
      if (payload.system) {
        messages.push({ role: 'system', content: String(payload.system) });
      }
      (Array.isArray(payload.messages) ? payload.messages : []).slice(-MAX_MESSAGES).forEach(m => {
        messages.push({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: String(m.content ?? '')
        });
      });

      try {
        let result = await callOpenAI(buildOpenAIBody(payload, messages, true));
        // Si el modelo no acepta "temperature", reintenta sin ella
        if (result.status === 400 && result.json?.error?.param === 'temperature') {
          result = await callOpenAI(buildOpenAIBody(payload, messages, false));
        }
        if (result.status !== 200) {
          console.error('OpenAI error', result.status, JSON.stringify(result.json?.error || result.json));
          return sendJSON(res, 502, { error: result.json?.error?.message || 'Error de OpenAI' });
        }
        const text = result.json.choices?.[0]?.message?.content;
        sendJSON(res, 200, { content: [{ type: 'text', text: text || 'Sin respuesta' }] });
      } catch (err) {
        sendJSON(res, 500, { error: err.message });
      }
    }).catch(err => {
      if (!res.headersSent) sendJSON(res, 413, { error: err.message });
    });

  // ─── Rutas nuevas: actividad de clasificación ───────────────────────────
  } else if (req.method === 'POST' && path === '/api/classify') {
    readBody(req).then(body => {
      try {
        const { name, classifications } = JSON.parse(body || '{}');
        if (!name || !classifications || typeof classifications !== 'object') {
          return sendJSON(res, 400, { error: 'Falta name o classifications' });
        }
        const idx = classifySubmissions.findIndex(s => s.name.toLowerCase() === String(name).trim().toLowerCase());
        const entry = { name: String(name).trim(), classifications, ts: Date.now() };
        if (idx >= 0) classifySubmissions[idx] = entry;
        else classifySubmissions.push(entry);
        sendJSON(res, 200, { ok: true });
      } catch (e) {
        sendJSON(res, 400, { error: 'Invalid JSON' });
      }
    }).catch(err => { if (!res.headersSent) sendJSON(res, 413, { error: err.message }); });

  } else if (req.method === 'GET' && path === '/api/classify/results') {
    sendJSON(res, 200, { submissions: classifySubmissions, finals: classifyFinals });

  } else if (req.method === 'POST' && path === '/api/classify/final') {
    readBody(req).then(body => {
      try {
        const { concept, bucket } = JSON.parse(body || '{}');
        if (!concept || !['filtrar','setter','cerrar'].includes(bucket)) {
          return sendJSON(res, 400, { error: 'Falta concept o bucket inválido' });
        }
        classifyFinals[concept] = bucket;
        sendJSON(res, 200, { ok: true });
      } catch (e) {
        sendJSON(res, 400, { error: 'Invalid JSON' });
      }
    }).catch(err => { if (!res.headersSent) sendJSON(res, 413, { error: err.message }); });

  } else if (req.method === 'GET' && path === '/api/classify/export.csv') {
    const rows = [['nombre', 'concepto', 'clasificacion', 'fecha']];
    classifySubmissions.forEach(s => {
      const date = new Date(s.ts).toLocaleString('es-MX');
      Object.entries(s.classifications).forEach(([concept, bucket]) => {
        rows.push([s.name, concept, bucket, date]);
      });
    });
    rows.push(['', '', '', '']);
    rows.push(['CLASIFICACIÓN FINAL', '', '', '']);
    Object.entries(classifyFinals).forEach(([concept, bucket]) => {
      rows.push(['Carlos (final)', concept, bucket, '']);
    });
    const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="clasificacion-eva.csv"'
    });
    res.end('\uFEFF' + csv);

  } else if (req.method === 'POST' && path === '/api/classify/reset') {
    classifySubmissions.length = 0;
    Object.keys(classifyFinals).forEach(k => delete classifyFinals[k]);
    sendJSON(res, 200, { ok: true });

  } else if (path === '/health') {
    res.writeHead(200);
    res.end('OK');
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

server.listen(PORT, () => console.log(`Proxy Simulador Citas — Nuwek corriendo en puerto ${PORT} · modelo ${MODEL}`));
