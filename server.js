import express from 'express';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';

const PORT = Number(process.env.PORT || 7860);
const API_ID = Number(process.env.TG_API_ID || 0);
const API_HASH = String(process.env.TG_API_HASH || '').trim();
const BOT_TOKEN = String(process.env.TG_BOT_TOKEN || '').trim();
const DEFAULT_CHAT_ID = String(process.env.TG_CHANNEL_ID || '').trim();
const BRIDGE_SECRET = String(process.env.BRIDGE_SECRET || '').trim();

const app = express();
const startedAt = Date.now();

let client = null;
let clientReady = false;
let connectPromise = null;
let lastError = '';

async function ensureClient() {
  if (client && clientReady && client.connected) return client;
  if (connectPromise) return connectPromise;

  connectPromise = (async () => {
    if (!API_ID || !API_HASH || !BOT_TOKEN) {
      throw new Error('Missing TG_API_ID, TG_API_HASH, or TG_BOT_TOKEN environment variables');
    }
    const session = new StringSession('');
    const c = new TelegramClient(session, API_ID, API_HASH, {
      connectionRetries: 5,
      autoReconnect: true,
      useWSS: false
    });
    await c.start({
      botAuthToken: BOT_TOKEN
    });
    client = c;
    clientReady = true;
    lastError = '';
    console.log('[MangaSetu Bridge] GramJS MTProto connected as bot!');
    return client;
  })();

  try {
    return await connectPromise;
  } catch (err) {
    lastError = String(err.message || err);
    clientReady = false;
    throw err;
  } finally {
    connectPromise = null;
  }
}

function checkAuth(req, res) {
  if (!BRIDGE_SECRET) return true;
  const hdr = String(req.headers['x-bridge-secret'] || req.query.secret || '').trim();
  if (hdr !== BRIDGE_SECRET) {
    res.status(403).json({ ok: false, error: 'Invalid bridge secret' });
    return false;
  }
  return true;
}

// Keep-Alive Health Endpoint (for UptimeRobot + Cloudflare Cron)
app.get(['/', '/health', '/ping'], async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    service: 'mangasetu-tg-bridge',
    connected: Boolean(client && clientReady && client.connected),
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    configured: Boolean(API_ID && API_HASH && BOT_TOKEN),
    lastError: lastError || undefined
  });
});

async function fetchMessageById(c, rawChatId, msgId) {
  const s = String(rawChatId || '').trim();
  if (s.startsWith('-100') || s.startsWith('@')) {
    const peer = /^-?\d+$/.test(s) ? Number(s) : s;
    const msgs = await c.getMessages(peer, { ids: [msgId] });
    return msgs && msgs[0];
  }
  try {
    const msgs = await c.getMessages(undefined, { ids: [msgId] });
    if (msgs && msgs[0]) return msgs[0];
  } catch (_) {}
  if (s) {
    const peer = /^-?\d+$/.test(s) ? Number(s) : s;
    const msgs = await c.getMessages(peer, { ids: [msgId] });
    return msgs && msgs[0];
  }
  return null;
}

async function streamTelegramMessage(req, res, rawChatId, rawMsgId) {
  if (!checkAuth(req, res)) return;
  const msgId = parseInt(String(rawMsgId || ''), 10);
  if (isNaN(msgId) || msgId <= 0) {
    return res.status(400).json({ ok: false, error: 'Invalid msgId' });
  }

  try {
    const c = await ensureClient();
    const msg = await fetchMessageById(c, rawChatId, msgId);
    if (!msg || !msg.media) {
      return res.status(404).json({ ok: false, error: 'Message or PDF media not found' });
    }

    const doc = msg.document;
    const size = doc && doc.size ? Number(doc.size) : 0;
    const mime = (doc && doc.mimeType) || 'application/pdf';

    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (size > 0) res.setHeader('Content-Length', String(size));

    if (req.method === 'HEAD') {
      return res.status(200).end();
    }

    const iter = c.iterDownload({
      file: msg.media,
      requestSize: 512 * 1024
    });

    for await (const chunk of iter) {
      if (res.writableEnded || req.aborted) break;
      const ok = res.write(chunk);
      if (!ok) {
        await new Promise(resolve => res.once('drain', resolve));
      }
    }
    if (!res.writableEnded) res.end();
  } catch (err) {
    console.error('[Stream Error]', err);
    if (!res.headersSent) {
      res.status(502).json({ ok: false, error: String(err.message || err) });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

app.all('/tg/:chatId/:msgId', (req, res) => {
  return streamTelegramMessage(req, res, req.params.chatId, req.params.msgId);
});

app.all('/tg-msg/:msgId', (req, res) => {
  return streamTelegramMessage(req, res, DEFAULT_CHAT_ID, req.params.msgId);
});

ensureClient().catch(err => console.warn('[Startup GramJS]', err.message));

setInterval(() => {
  if (API_ID && API_HASH && BOT_TOKEN) {
    ensureClient().catch(() => {});
  }
}, 10 * 60 * 1000);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[MangaSetu Bridge] Listening on port ${PORT}`);
});
