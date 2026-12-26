import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';

const PORT = Number(process.env.PORT || 7860);
const API_ID = Number(process.env.TG_API_ID || 0);
const API_HASH = String(process.env.TG_API_HASH || '').trim();
const BOT_TOKEN = String(process.env.TG_BOT_TOKEN || '').trim();
const TG_SESSION = String(process.env.TG_SESSION || '').trim();
const DEFAULT_CHAT_ID = String(process.env.TG_CHANNEL_ID || '').trim();
const BRIDGE_SECRET = String(process.env.BRIDGE_SECRET || '').trim();

// MangaSetu Admin Bot Config
const ADMIN_TG_IDS = String(process.env.ADMIN_TG_IDS || '5195665501')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const MANGASETU_GAS_URL = String(
  process.env.MANGASETU_GAS_URL ||
    'https://script.google.com/macros/s/AKfycbxgNVP1A4Pk02ijhHJ_ucY9r8FdIh6psN4tK6OB9n4qmWcrxMwJ76P5_dxPHQryGKVQ/exec'
).trim();
const CF_CDN_BASE = String(
  process.env.CF_CDN_BASE || 'https://mangasetu-cdn.eisitalinecustomercare.workers.dev'
).replace(/\/+$/, '');
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || 'eisitalinecustomercare@gmail.com').trim();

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
    const session = new StringSession(TG_SESSION);
    const c = new TelegramClient(session, API_ID, API_HASH, {
      connectionRetries: 5,
      autoReconnect: true,
      useWSS: false
    });
    let reused = false;
    if (TG_SESSION) {
      await c.connect();
      reused = await c.checkAuthorization();
    }
    if (!reused) {
      await c.start({
        botAuthToken: BOT_TOKEN
      });
      const saved = c.session.save();
      if (saved) {
        console.log('[TG_SESSION] Copy this exact string into Render Env Var TG_SESSION (prevents FloodWait on restart):');
        console.log(saved);
      }
    }
    client = c;
    clientReady = true;
    lastError = '';
    console.log(`[MangaSetu Bridge] GramJS MTProto connected as bot! (session=${reused ? 'reused' : 'fresh-login'})`);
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

// ==================== KEEP-ALIVE HEALTH ENDPOINT ====================
app.get(['/', '/health', '/ping'], async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    service: 'mangasetu-tg-bridge',
    version: '2.4.4',
    webp: Boolean(_sharpReady),
    connected: Boolean(client && clientReady && client.connected),
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    configured: Boolean(API_ID && API_HASH && BOT_TOKEN),
    botPolling: botPollingActive,
    lastError: lastError || undefined
  });
});

// ==================== GRAMJS MESSAGE & STREAMING HELPERS ====================
async function fetchMessagesByIds(c, rawChatId, msgIds) {
  const s = String(rawChatId || '').trim();
  const results = [];
  // Fetch in chunks of 100 (MTProto limit per call)
  for (let i = 0; i < msgIds.length; i += 100) {
    const batch = msgIds.slice(i, i + 100);
    let msgs = null;
    if (s.startsWith('-100') || s.startsWith('@')) {
      const peer = /^-?\d+$/.test(s) ? Number(s) : s;
      msgs = await c.getMessages(peer, { ids: batch });
    } else {
      try {
        msgs = await c.getMessages(undefined, { ids: batch });
      } catch (_) {}
      if ((!msgs || !msgs.some(Boolean)) && s) {
        const peer = /^-?\d+$/.test(s) ? Number(s) : s;
        msgs = await c.getMessages(peer, { ids: batch });
      }
    }
    if (Array.isArray(msgs)) {
      for (const m of msgs) {
        if (m) results.push(m);
      }
    }
  }
  return results;
}

async function fetchMessageById(c, rawChatId, msgId) {
  const msgs = await fetchMessagesByIds(c, rawChatId, [msgId]);
  return msgs[0] || null;
}

function getDocumentFilename(msg) {
  const doc = msg && msg.document;
  if (!doc) return '';
  const attrs = doc.attributes || [];
  for (const a of attrs) {
    if (a && a.fileName) return String(a.fileName);
  }
  return '';
}

function isPdfMessage(msg) {
  if (!msg || !msg.document) return false;
  const mime = String(msg.document.mimeType || '').toLowerCase();
  const fname = getDocumentFilename(msg).toLowerCase();
  return mime === 'application/pdf' || fname.endsWith('.pdf');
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

// ==================== TELEGRAM ADMIN BOT (PASTE & RANGE BULK IMPORT) ====================
let botPollingActive = false;
let botUpdateOffset = 0;

// Pending import sessions keyed by admin Telegram user ID
// { chatId, items: [{ msgId, chatId, filename, size, number, endNumber, label, url }], seriesCache: [...], createdAt }
const pendingImports = new Map();

async function tgBotApi(method, payload = null) {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
  const opts = payload
    ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }
    : { method: 'GET' };
  const res = await fetch(url, opts);
  return res.json();
}

async function sendTgText(chatId, text, replyMarkup = undefined) {
  const body = { chat_id: chatId, text, disable_web_page_preview: true };
  if (replyMarkup) body.reply_markup = replyMarkup;
  return tgBotApi('sendMessage', body);
}

async function editTgText(chatId, messageId, text, replyMarkup = undefined) {
  const body = { chat_id: chatId, message_id: messageId, text, disable_web_page_preview: true };
  if (replyMarkup) body.reply_markup = replyMarkup;
  return tgBotApi('editMessageText', body);
}

function parseTelegramLinks(text) {
  const links = [];
  const str = String(text || '');
  // Matches https://t.me/c/<internalId>/<msgId> or https://t.me/<username>/<msgId>
  const re = /https?:\/\/(?:t\.me|telegram\.me)\/(?:c\/(\d+)|([a-zA-Z0-9_]{4,}))\/(\d+)/gi;
  let m;
  while ((m = re.exec(str)) !== null) {
    const msgId = parseInt(m[3], 10);
    if (!msgId || isNaN(msgId)) continue;
    const chatId = m[1] ? `-100${m[1]}` : `@${m[2]}`;
    links.push({ chatId, msgId });
  }
  return links;
}

function extractChapterInfo(filename) {
  const clean = String(filename || '').replace(/\.pdf$/i, '').trim();
  // 1. Explicit bracket prefix like [000], [369.1], [1-10]
  let m = clean.match(/^\[\s*(\d+(?:\.\d+)?)\s*(?:-|–|—)\s*(\d+(?:\.\d+)?)\s*\]/);
  if (m) {
    const s = parseFloat(m[1]), e = parseFloat(m[2]);
    if (!isNaN(s) && !isNaN(e) && e > s) return { number: s, endNumber: e, label: `${s}-${e}` };
  }
  m = clean.match(/^\[\s*(?:ch(?:apter)?[\s._-]*)?(\d+(?:\.\d+)?)\s*\]/i);
  if (m) {
    const n = parseFloat(m[1]);
    if (!isNaN(n)) return { number: n, endNumber: null, label: '' };
  }
  // 2. Range like Ch 1-10 or 11-20
  m = clean.match(/(?:ch(?:apter|s)?[\s._-]*)?(\d+(?:\.\d+)?)\s*(?:-|–|—|\bto\b)\s*(\d+(?:\.\d+)?)/i);
  if (m) {
    const startNum = parseFloat(m[1]);
    const endNum = parseFloat(m[2]);
    if (!isNaN(startNum) && !isNaN(endNum) && endNum > startNum) {
      return { number: startNum, endNumber: endNum, label: `${startNum}-${endNum}` };
    }
  }
  // 3. Explicit Ch/Chapter/Ep keyword (including Chapter 0 / 000 / 369.1)
  m = clean.match(/(?:ch(?:apter)?|ep(?:isode)?)[\s._#-]*(\d+(?:\.\d+)?)/i);
  if (m) {
    const n = parseFloat(m[1]);
    if (!isNaN(n)) return { number: n, endNumber: null, label: '' };
  }
  // 4. Fallback: first number in filename (supports 0 / 000 / decimals)
  m = clean.match(/(\d+(?:\.\d+)?)/);
  if (m) {
    const n = parseFloat(m[1]);
    if (!isNaN(n)) return { number: n, endNumber: null, label: '' };
  }
  return null;
}

function buildCdnUrl(chatId, msgId) {
  if (!chatId || String(chatId) === String(DEFAULT_CHAT_ID)) {
    return `${CF_CDN_BASE}/tg-msg/${msgId}`;
  }
  return `${CF_CDN_BASE}/tg/${encodeURIComponent(chatId)}/${msgId}`;
}

async function fetchMangaSetuSeries() {
  const res = await fetch(MANGASETU_GAS_URL, { redirect: 'follow' });
  const data = await res.json();
  if (!data || !data.ok || !Array.isArray(data.series)) {
    throw new Error(data?.error || 'Could not load MangaSetu series DB');
  }
  return data.series;
}

async function saveMangaSetuSeries(series) {
  const res = await fetch(MANGASETU_GAS_URL, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'syncAdminState',
      auth: { email: ADMIN_EMAIL, provider: 'google', bridgeSecret: BRIDGE_SECRET },
      series
    })
  });
  const data = await res.json();
  if (!data || !data.ok) {
    throw new Error(data?.error || 'Apps Script syncAdminState failed');
  }
  return data;
}

async function sendMangaSetuPush(title, body, seriesId) {
  try {
    await fetch(`${CF_CDN_BASE}/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        auth: { email: ADMIN_EMAIL, provider: 'google', bridgeSecret: BRIDGE_SECRET },
        title,
        body,
        seriesId
      })
    });
  } catch (err) {
    console.warn('[Push Notify Error]', err.message);
  }
}

function buildSeriesKeyboard(seriesList, page = 0) {
  const PAGE_SIZE = 8;
  const totalPages = Math.max(1, Math.ceil(seriesList.length / PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = seriesList.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const rows = slice.map((s, idx) => {
    const globalIdx = safePage * PAGE_SIZE + idx;
    const chCount = Array.isArray(s.chapters) ? s.chapters.length : 0;
    const shortTitle = String(s.title || 'Untitled').slice(0, 38);
    return [{ text: `📖 ${shortTitle} (${chCount})`, callback_data: `ms_add:${globalIdx}` }];
  });

  const nav = [];
  if (safePage > 0) nav.push({ text: '⬅️ Prev', callback_data: `ms_page:${safePage - 1}` });
  if (safePage < totalPages - 1) nav.push({ text: 'Next ➡️', callback_data: `ms_page:${safePage + 1}` });
  if (nav.length) rows.push(nav);

  rows.push([{ text: '❌ Cancel', callback_data: 'ms_cancel' }]);
  return { inline_keyboard: rows };
}

async function handleLinksFromAdmin(chatId, userId, links) {
  // Determine single link vs range (2 links)
  const first = links[0];
  const last = links.length >= 2 ? links[links.length - 1] : first;
  const targetChatId = first.chatId || DEFAULT_CHAT_ID;

  let startId = Math.min(first.msgId, last.msgId);
  let endId = Math.max(first.msgId, last.msgId);
  const span = endId - startId + 1;

  if (span > 500) {
    await sendTgText(
      chatId,
      `⚠️ Ek baar mein max 500 messages scan ho sakte hain (tumne ${span} ki range di hai). Chhote batch mein bhejo (jaise 1-200, phir 201-400).`
    );
    return;
  }

  const statusMsg = await sendTgText(
    chatId,
    span === 1
      ? `⏳ Message #${startId} fetch kar raha hoon...`
      : `⏳ Messages #${startId} se #${endId} (${span} slots) scan kar raha hoon...`
  );
  const statusMsgId = statusMsg?.result?.message_id;

  try {
    const c = await ensureClient();
    const ids = [];
    for (let id = startId; id <= endId; id++) ids.push(id);

    const msgs = await fetchMessagesByIds(c, targetChatId, ids);
    const pdfMsgs = msgs.filter(isPdfMessage).sort((a, b) => a.id - b.id);

    if (!pdfMsgs.length) {
      const errTxt = `❌ Messages #${startId}–#${endId} ke beech koi PDF file nahi mili.`;
      if (statusMsgId) await editTgText(chatId, statusMsgId, errTxt);
      else await sendTgText(chatId, errTxt);
      return;
    }

    const items = pdfMsgs.map((m, idx) => {
      const filename = getDocumentFilename(m) || `Chapter_${idx + 1}.pdf`;
      const size = m.document && m.document.size ? Number(m.document.size) : 0;
      const info = extractChapterInfo(filename);
      const number = info && info.number !== null && !isNaN(info.number) ? info.number : idx + 1;
      return {
        msgId: m.id,
        chatId: targetChatId,
        filename,
        size,
        number,
        endNumber: info ? info.endNumber : null,
        label: info ? info.label : '',
        url: buildCdnUrl(targetChatId, m.id)
      };
    });

    items.sort((a, b) => a.number - b.number || a.msgId - b.msgId);

    const seriesList = await fetchMangaSetuSeries();
    pendingImports.set(String(userId), {
      chatId,
      items,
      seriesCache: seriesList,
      createdAt: Date.now()
    });

    const firstItem = items[0];
    const lastItem = items[items.length - 1];
    const totalMb = (items.reduce((s, it) => s + it.size, 0) / (1024 * 1024)).toFixed(1);

    let summary = '';
    if (items.length === 1) {
      summary =
        `✅ 1 PDF Ready!\n` +
        `📄 File: ${firstItem.filename}\n` +
        `🔢 Chapter: ${firstItem.label || firstItem.number} (${totalMb} MB)\n` +
        `🔗 CDN: ${firstItem.url}\n\n` +
        `👇 Kis series mein add karu? (1 tap mein set ho jayega):`;
    } else {
      summary =
        `📦 ${items.length} PDFs Ready! (${totalMb} MB total)\n` +
        `🟢 First: Ch ${firstItem.label || firstItem.number} (msg #${firstItem.msgId})\n` +
        `🔵 Last: Ch ${lastItem.label || lastItem.number} (msg #${lastItem.msgId})\n\n` +
        `👇 Kis series mein add karu? (1 tap mein saare ${items.length} chapters set ho jayenge):`;
    }

    const kb = buildSeriesKeyboard(seriesList, 0);
    if (statusMsgId) await editTgText(chatId, statusMsgId, summary, kb);
    else await sendTgText(chatId, summary, kb);
  } catch (err) {
    console.error('[Bot Import Error]', err);
    const errTxt = `❌ Error: ${err.message || err}`;
    if (statusMsgId) await editTgText(chatId, statusMsgId, errTxt);
    else await sendTgText(chatId, errTxt);
  }
}

async function handleBotUpdate(upd) {
  // 1. Callback query (Series selection button)
  if (upd.callback_query) {
    const cq = upd.callback_query;
    const fromId = String(cq.from?.id || '');
    const chatId = cq.message?.chat?.id;
    const msgId = cq.message?.message_id;
    const data = String(cq.data || '');

    if (!ADMIN_TG_IDS.includes(fromId)) {
      await tgBotApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'Unauthorized', show_alert: true });
      return;
    }

    const session = pendingImports.get(fromId);
    if (data === 'ms_cancel') {
      pendingImports.delete(fromId);
      await tgBotApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'Cancelled' });
      if (chatId && msgId) await editTgText(chatId, msgId, '❌ Import cancel kar diya.');
      return;
    }

    if (!session) {
      await tgBotApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'Session expired. Link dobara paste karo.', show_alert: true });
      return;
    }

    if (data.startsWith('ms_page:')) {
      const page = parseInt(data.split(':')[1], 10) || 0;
      await tgBotApi('answerCallbackQuery', { callback_query_id: cq.id });
      const kb = buildSeriesKeyboard(session.seriesCache, page);
      await tgBotApi('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: kb });
      return;
    }

    if (data.startsWith('ms_add:')) {
      const idx = parseInt(data.split(':')[1], 10);
      const picked = session.seriesCache[idx];
      if (!picked) {
        await tgBotApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'Series not found' });
        return;
      }

      await tgBotApi('answerCallbackQuery', { callback_query_id: cq.id, text: `Saving to ${picked.title}...` });
      if (chatId && msgId) {
        await editTgText(chatId, msgId, `⏳ ${session.items.length} chapter(s) "${picked.title}" mein save ho rahe hain...`);
      }

      try {
        // Reload fresh DB before saving so we never overwrite concurrent edits
        const freshSeries = await fetchMangaSetuSeries();
        const target = freshSeries.find(s => s.id === picked.id);
        if (!target) throw new Error('Series DB mein nahi mili');
        if (!Array.isArray(target.chapters)) target.chapters = [];

        const now = Date.now();
        const ts4 = String(now).slice(-4);
        let added = 0;
        let replaced = 0;

        session.items.forEach((it, i) => {
          const existingIdx = target.chapters.findIndex(
            ch => Number(ch.number) === Number(it.number) && String(ch.label || '') === String(it.label || '')
          );
          const chObj = {
            id: existingIdx >= 0 ? target.chapters[existingIdx].id : `${target.id}-ch-${it.number}-${ts4}-${i}`,
            number: it.number,
            label: it.label || '',
            title: existingIdx >= 0 ? String(target.chapters[existingIdx].title || '') : '',
            views: existingIdx >= 0 ? Number(target.chapters[existingIdx].views || 0) : 0,
            createdAt: now + i,
            pages: [it.url]
          };
          if (existingIdx >= 0) {
            target.chapters[existingIdx] = chObj;
            replaced++;
          } else {
            target.chapters.push(chObj);
            added++;
          }
        });

        // Sort newest chapter first (same order as MangaSetu Admin Studio)
        target.chapters.sort((a, b) => Number(b.number) - Number(a.number));
        target.updatedAt = now;

        await saveMangaSetuSeries(freshSeries);
        pendingImports.delete(fromId);

        // Send 1 clean push notification if new chapters were added
        if (added > 0) {
          const firstIt = session.items[0];
          const lastIt = session.items[session.items.length - 1];
          const notifBody =
            added === 1
              ? `Chapter ${firstIt.label || firstIt.number} is now live!`
              : `${added} New Chapters Added (Ch ${firstIt.label || firstIt.number} – ${lastIt.label || lastIt.number})!`;
          await sendMangaSetuPush(`🔥 ${target.title}`, notifBody, target.id);
        }

        const doneMsg =
          `✅ Done! "${target.title}" updated!\n` +
          `➕ New Added: ${added}\n` +
          `🔄 Replaced/Migrated: ${replaced}\n` +
          `📚 Total Chapters: ${target.chapters.length}` +
          (added > 0 ? `\n🔔 Push notification sent!` : '');
        if (chatId && msgId) await editTgText(chatId, msgId, doneMsg);
        else await sendTgText(chatId, doneMsg);
      } catch (err) {
        console.error('[Bot Save Error]', err);
        const failMsg = `❌ Save fail hua: ${err.message || err}`;
        if (chatId && msgId) await editTgText(chatId, msgId, failMsg);
        else await sendTgText(chatId, failMsg);
      }
    }
    return;
  }

  // 2. Normal DM message from admin
  const msg = upd.message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  const fromId = String(msg.from?.id || '');
  const chatId = msg.chat.id;
  if (!ADMIN_TG_IDS.includes(fromId)) {
    return; // Silently ignore non-admins
  }

  const text = String(msg.text || msg.caption || '').trim();
  if (!text) return;

  if (text === '/start' || text === '/help') {
    await sendTgText(
      chatId,
      `🤖 MangaSetu Auto-Import Bot Ready!\n\n` +
        `1️⃣ Single Chapter Add:\n` +
        `Channel se 1 PDF ka link copy karke yahan paste karo:\n` +
        `https://t.me/c/6077996734/5\n\n` +
        `2️⃣ Bulk Range Add (e.g. Ch 1 se 100):\n` +
        `Chapter 1 aur Chapter 100 dono ke link ek hi message mein paste kar do:\n` +
        `https://t.me/c/6077996734/5\n` +
        `https://t.me/c/6077996734/104\n\n` +
        `Bot beech ke saare PDFs khud fetch karega — bas series tap karo aur sab MangaSetu app mein live ho jayenge!\n\n` +
        `Commands: /series | /cancel`
    );
    return;
  }

  if (text === '/cancel') {
    pendingImports.delete(fromId);
    await sendTgText(chatId, '✅ Pending import clear kar diya.');
    return;
  }

  if (text === '/series') {
    try {
      const list = await fetchMangaSetuSeries();
      const lines = list.map((s, i) => `${i + 1}. ${s.title} (${(s.chapters || []).length} ch)`);
      await sendTgText(chatId, `📚 MangaSetu Series (${list.length}):\n\n${lines.join('\n')}`.slice(0, 4000));
    } catch (err) {
      await sendTgText(chatId, `❌ Error: ${err.message}`);
    }
    return;
  }

  const links = parseTelegramLinks(text);
  if (links.length > 0) {
    await handleLinksFromAdmin(chatId, fromId, links);
    return;
  }

  await sendTgText(
    chatId,
    `💡 Channel ka message link paste karo (1 link single chapter ke liye, ya 2 links start-to-end bulk range ke liye).\nExample:\nhttps://t.me/c/6077996734/5\nhttps://t.me/c/6077996734/104`
  );
}

async function startBotPolling() {
  if (!BOT_TOKEN || botPollingActive) return;
  botPollingActive = true;
  console.log('[MangaSetu Bot] Starting Telegram Bot API polling...');

  while (botPollingActive) {
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?timeout=25&offset=${botUpdateOffset}&allowed_updates=${encodeURIComponent(
          JSON.stringify(['message', 'callback_query'])
        )}`
      );
      const data = await res.json();
      if (data && data.ok && Array.isArray(data.result)) {
        for (const upd of data.result) {
          botUpdateOffset = Math.max(botUpdateOffset, Number(upd.update_id) + 1);
          handleBotUpdate(upd).catch(err => console.error('[Bot Update Err]', err));
        }
      } else if (data && data.error_code === 409) {
        // Another instance restarting during Render zero-downtime deploy; wait 3s
        await new Promise(r => setTimeout(r, 3000));
      } else {
        await new Promise(r => setTimeout(r, 2000));
      }
    } catch (err) {
      console.warn('[Bot Poll Warn]', err.message);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

// Self-warm GramJS + start Bot polling on startup
ensureClient().catch(err => console.warn('[Startup GramJS]', err.message));
startBotPolling();

// Internal 10-minute heartbeat to keep MTProto connection alive
setInterval(() => {
  if (API_ID && API_HASH && BOT_TOKEN) {
    ensureClient().catch(() => {});
  }
}, 10 * 60 * 1000);


// ==================== LARGE PDF HD STREAM ENGINE (v2.1, >35 MB -> 250 MB) ====================
const PDF_CACHE_DIR = '/tmp/ms_pdf_cache';
const MAX_PDF_CACHE_BYTES = 350 * 1024 * 1024; // Keep Render /tmp lean
const MIN_PAGE_JPEG_BYTES = 4096;
const _pdfMetaMem = new Map(); // cacheKey -> { filePath, streams, lastUsed }
const _pdfInFlight = new Map(); // cacheKey -> Promise

try { fs.mkdirSync(PDF_CACHE_DIR, { recursive: true }); } catch {}

function decodeAscii85Node(buf, start, end) {
  const out = [];
  let tuple = 0, count = 0;
  for (let i = start; i < end; i++) {
    const c = buf[i];
    if (c <= 32) continue;
    if (c === 126) break; // '~>'
    if (c === 122 && count === 0) { out.push(0, 0, 0, 0); continue; }
    if (c < 33 || c > 117) continue;
    tuple = tuple * 85 + (c - 33);
    count++;
    if (count === 5) {
      out.push((tuple >>> 24) & 255, (tuple >>> 16) & 255, (tuple >>> 8) & 255, tuple & 255);
      tuple = 0; count = 0;
    }
  }
  if (count > 1) {
    for (let j = count; j < 5; j++) tuple = tuple * 85 + 84;
    if (count >= 2) out.push((tuple >>> 24) & 255);
    if (count >= 3) out.push((tuple >>> 16) & 255);
    if (count >= 4) out.push((tuple >>> 8) & 255);
  }
  return Buffer.from(out);
}

function findPdfImageStreamsNode(buf) {
  const streams = [];
  const streamTok = Buffer.from('stream');
  const endTok = Buffer.from('endstream');
  let pos = 0;
  while (pos < buf.length - 12) {
    const idx = buf.indexOf(streamTok, pos);
    if (idx < 0) break;
    const prev = idx > 0 ? buf[idx - 1] : 10;
    if (prev !== 10 && prev !== 13 && prev !== 62 && prev !== 32) { pos = idx + 6; continue; }
    let sStart = idx + 6;
    if (buf[sStart] === 13 && buf[sStart + 1] === 10) sStart += 2;
    else if (buf[sStart] === 10 || buf[sStart] === 13) sStart += 1;
    else { pos = idx + 6; continue; }

    const dictStr = buf.subarray(Math.max(0, idx - 420), idx).toString('latin1');
    if (!dictStr.includes('/DCTDecode')) { pos = sStart; continue; }
    const isA85 = dictStr.includes('/ASCII85Decode');

    const endIdx = buf.indexOf(endTok, sStart + 16);
    if (endIdx < 0) break;
    let sEnd = endIdx;
    while (sEnd > sStart && (buf[sEnd - 1] === 10 || buf[sEnd - 1] === 13)) sEnd--;

    if (sEnd - sStart >= MIN_PAGE_JPEG_BYTES) {
      if (!isA85 && buf[sStart] === 0xFF && buf[sStart + 1] === 0xD8) {
        streams.push({ start: sStart, end: sEnd, a85: false });
      } else if (isA85) {
        streams.push({ start: sStart, end: sEnd, a85: true });
      }
    }
    pos = endIdx + 9;
  }
  return streams;
}

function prunePdfCache() {
  try {
    const entries = [..._pdfMetaMem.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    let total = 0;
    for (const [, v] of entries) total += v.size || 0;
    for (const [k, v] of entries) {
      if (total <= MAX_PDF_CACHE_BYTES) break;
      try { fs.unlinkSync(v.filePath); } catch {}
      _pdfMetaMem.delete(k);
      total -= v.size || 0;
    }
  } catch {}
}

async function ensurePdfCached(req) {
  const secretOk = checkBridgeSecret(req);
  if (!secretOk) {
    const err = new Error('Unauthorized');
    err.status = 401;
    throw err;
  }
  const pdfUrl = String(req.query.url || '').trim();
  const tgMsg = String(req.query.tgMsg || '').trim();
  const tgChat = String(req.query.tgChat || '').trim();
  let cacheKey = '';
  if (tgMsg) cacheKey = `tg:${tgChat || 'default'}:${tgMsg}`;
  else if (pdfUrl) cacheKey = `url:${pdfUrl}`;
  else {
    const err = new Error('Missing url or tgMsg query param');
    err.status = 400;
    throw err;
  }

  const existing = _pdfMetaMem.get(cacheKey);
  if (existing && fs.existsSync(existing.filePath)) {
    existing.lastUsed = Date.now();
    return existing;
  }
  if (_pdfInFlight.has(cacheKey)) {
    const inflight = _pdfInFlight.get(cacheKey);
    if (Date.now() - (inflight.startedAt || 0) < 90000) return inflight.promise;
    _pdfInFlight.delete(cacheKey);
  }

  const task = (async () => {
    const hash = crypto.createHash('sha1').update(cacheKey).digest('hex');
    const filePath = path.join(PDF_CACHE_DIR, `${hash}.pdf`);
    let buf = null;
    if (tgMsg) {
      // Direct Telegram MTProto download in 512 KB chunks (v2.4.4):
      // Eliminates the 20s self-loop timeout (Render -> CF -> Render) that made >35 MB volumes take 54s!
      const c = await ensureClient();
      const msg = await fetchMessageById(c, tgChat || DEFAULT_CHAT_ID, parseInt(tgMsg, 10));
      if (!msg || !msg.media) throw Object.assign(new Error('Telegram message/media not found'), { status: 404 });
      const chunks = [];
      for await (const chunk of c.iterDownload({ file: msg.media, requestSize: 512 * 1024 })) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      buf = Buffer.concat(chunks);
    } else {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 45000);
      const resp = await fetch(pdfUrl, { redirect: 'follow', signal: ctrl.signal });
      clearTimeout(timer);
      if (!resp.ok) throw Object.assign(new Error(`Upstream PDF HTTP ${resp.status}`), { status: resp.status });
      const arr = await resp.arrayBuffer();
      buf = Buffer.from(arr);
    }
    if (!buf || buf.length < 1000) throw Object.assign(new Error('Downloaded PDF empty/invalid'), { status: 502 });
    const streams = findPdfImageStreamsNode(buf);
    if (!streams.length) throw Object.assign(new Error('No embedded JPEG pages found'), { status: 422 });
    fs.writeFileSync(filePath, buf);
    const meta = { filePath, streams, size: buf.length, lastUsed: Date.now() };
    _pdfMetaMem.set(cacheKey, meta);
    prunePdfCache();
    return meta;
  })().finally(() => _pdfInFlight.delete(cacheKey));

  _pdfInFlight.set(cacheKey, { startedAt: Date.now(), promise: task });
  return task;
}

function checkBridgeSecret(req) {
  if (!BRIDGE_SECRET) return true;
  const hdr = String(req.headers['x-mangasetu-secret'] || req.headers['x-bridge-secret'] || req.query.secret || '').trim();
  return hdr === BRIDGE_SECRET;
}

// ==================== WEBP COMPRESSION ENGINE (v2.4.0, sharp + JPEG fallback) ====================
let _sharpMod = null;
let _sharpReady = false;
let _sharpInitPromise = null;

async function getSharp() {
  if (_sharpMod) return _sharpMod;
  if (_sharpInitPromise) return _sharpInitPromise;
  _sharpInitPromise = (async () => {
    try {
      const mod = await import('sharp');
      _sharpMod = mod.default || mod;
      try { _sharpMod.concurrency(1); _sharpMod.cache(false); } catch {}
      _sharpReady = true;
      console.log('[MangaSetu Bridge] sharp WebP engine enabled!');
      return _sharpMod;
    } catch (err) {
      _sharpReady = false;
      console.warn('[MangaSetu Bridge] sharp not installed; serving JPEG fallback:', err.message);
      return null;
    }
  })();
  return _sharpInitPromise;
}
// Warm up sharp check at startup
getSharp().catch(() => {});

const WEBP_MEM_MAX_BYTES = 45 * 1024 * 1024;
const _webpPageMem = new Map(); // key -> { buf, ct, fmt, size, lastUsed }
let _webpPageMemBytes = 0;

function putWebpPageMem(key, entry) {
  if (_webpPageMem.has(key)) {
    _webpPageMemBytes -= _webpPageMem.get(key).size;
    _webpPageMem.delete(key);
  }
  _webpPageMem.set(key, entry);
  _webpPageMemBytes += entry.size;
  if (_webpPageMemBytes > WEBP_MEM_MAX_BYTES) {
    const oldest = [..._webpPageMem.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [k, v] of oldest) {
      if (_webpPageMemBytes <= WEBP_MEM_MAX_BYTES * 0.8) break;
      _webpPageMem.delete(k);
      _webpPageMemBytes -= v.size;
    }
  }
}

async function convertJpegToWebpBuf(jpegBuf, quality = 78) {
  const sharpFn = await getSharp();
  if (!sharpFn || !jpegBuf || jpegBuf.length < 16384) return null;
  const q = Math.max(50, Math.min(92, parseInt(String(quality || 78), 10) || 78));
  try {
    const out = await sharpFn(jpegBuf)
      .webp({ quality: q, effort: 1, smartSubsample: true })
      .toBuffer();
    if (out && out.length > 1024 && out.length < jpegBuf.length) {
      return out;
    }
    return null;
  } catch (err) {
    console.warn('[WebP Convert Warn]', err.message);
    return null;
  }
}

let _webpBusy = false;
app.post(
  '/webp',
  express.raw({ type: ['image/jpeg', 'image/png', 'application/octet-stream'], limit: '15mb' }),
  async (req, res) => {
    if (!checkBridgeSecret(req)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
    // Zero-stall guard: if Render 0.1 vCPU is already converting 1 page, bail out in <1ms!
    if (_webpBusy) {
      return res.status(204).end();
    }
    const sharpFn = await getSharp();
    if (!sharpFn) {
      return res.status(503).json({ ok: false, error: 'sharp not installed' });
    }
    const input = req.body;
    if (!Buffer.isBuffer(input) || input.length < 1024) {
      return res.status(400).json({ ok: false, error: 'Empty or invalid image body' });
    }
    const q = Math.max(50, Math.min(92, parseInt(String(req.query.q || '70'), 10) || 70));
    _webpBusy = true;
    try {
      const webp = await convertJpegToWebpBuf(input, q);
      if (!webp) {
        return res.status(204).end();
      }
      res.setHeader('Content-Type', 'image/webp');
      res.setHeader('Content-Length', String(webp.length));
      res.setHeader('X-MangaSetu-Format', 'webp');
      res.setHeader('X-Original-Bytes', String(input.length));
      res.setHeader('X-WebP-Bytes', String(webp.length));
      return res.end(webp);
    } finally {
      _webpBusy = false;
    }
  }
);

app.get('/pdf-meta', async (req, res) => {
  try {
    const meta = await ensurePdfCached(req);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-MangaSetu-Origin', 'render-bridge');
    return res.json({ ok: true, pages: meta.streams.length, mode: 'stream', encoding: _sharpReady ? 'webp' : 'jpeg', sizeBytes: meta.size, origin: 'render-bridge' });
  } catch (e) {
    return res.status(e.status || 500).json({ ok: false, fallback: 'pdf', error: String(e.message || e) });
  }
});

app.get('/pdf-page/:pageNum', async (req, res) => {
  try {
    const p = parseInt(req.params.pageNum, 10);
    if (!p || p < 1) return res.status(400).send('Invalid page number');
    const meta = await ensurePdfCached(req);
    if (p > meta.streams.length) return res.status(404).send('Page out of range');

    const wantJpeg = String(req.query.fmt || '').toLowerCase() === 'jpeg';
    const q = Math.max(50, Math.min(92, parseInt(String(req.query.q || '78'), 10) || 78));
    const memKey = `${meta.filePath}:${p}:${wantJpeg ? 'jpg' : 'webp'}:${q}`;
    const hit = _webpPageMem.get(memKey);
    if (hit) {
      hit.lastUsed = Date.now();
      res.setHeader('Content-Type', hit.ct);
      res.setHeader('Content-Length', String(hit.buf.length));
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('X-MangaSetu-Origin', 'render-bridge-mem');
      res.setHeader('X-MangaSetu-Format', hit.fmt);
      return res.end(hit.buf);
    }

    const s = meta.streams[p - 1];
    const len = s.end - s.start;
    const fh = await fs.promises.open(meta.filePath, 'r');
    const slice = Buffer.allocUnsafe(len);
    try {
      await fh.read(slice, 0, len, s.start);
    } finally {
      await fh.close();
    }
    const jpgBuf = s.a85 ? decodeAscii85Node(slice, 0, slice.length) : slice;

    let finalBuf = jpgBuf;
    let ct = 'image/jpeg';
    let fmt = 'jpeg';
    if (!wantJpeg) {
      const webpBuf = await convertJpegToWebpBuf(jpgBuf, q);
      if (webpBuf) {
        finalBuf = webpBuf;
        ct = 'image/webp';
        fmt = 'webp';
      }
    }

    putWebpPageMem(memKey, { buf: finalBuf, ct, fmt, size: finalBuf.length, lastUsed: Date.now() });
    res.setHeader('Content-Type', ct);
    res.setHeader('Content-Length', String(finalBuf.length));
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-MangaSetu-Origin', 'render-bridge');
    res.setHeader('X-MangaSetu-Format', fmt);
    return res.end(finalBuf);
  } catch (e) {
    return res.status(e.status || 500).json({ ok: false, error: String(e.message || e) });
  }
});


// ==================== READ-ONLY TELEGRAM RANGE SCANNER FOR APP ADMIN BULK IMPORT (v2.3) ====================
app.options('/tg-scan', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  return res.status(204).end();
});

app.get('/tg-scan', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  try {
    const startId = parseInt(String(req.query.start || ''), 10);
    const endId = parseInt(String(req.query.end || req.query.start || ''), 10);
    const rawChat = String(req.query.chatId || '').trim();
    if (!startId || !endId || startId < 1 || endId < 1) {
      return res.status(400).json({ ok: false, error: 'Invalid start/end message IDs' });
    }
    const minId = Math.min(startId, endId);
    const maxId = Math.max(startId, endId);
    const span = maxId - minId + 1;
    if (span > 500) {
      return res.status(400).json({ ok: false, error: `Max 500 messages per batch (requested ${span})` });
    }
    const c = await ensureClient();
    const targetChat = rawChat || DEFAULT_CHAT_ID;
    const ids = [];
    for (let id = minId; id <= maxId; id++) ids.push(id);
    const msgs = await fetchMessagesByIds(c, targetChat, ids);
    const pdfMsgs = msgs.filter(isPdfMessage).sort((a, b) => a.id - b.id);
    const items = [];
    for (const m of pdfMsgs) {
      const fileName = getDocumentFilename(m);
      const caption = String(m.message || '').trim();
      const info = extractChapterInfo(fileName) || extractChapterInfo(caption);
      const size = m.document && m.document.size ? Number(m.document.size) : 0;
      items.push({
        msgId: m.id,
        fileName,
        number: info ? info.number : null,
        label: info ? (info.label || '') : '',
        url: buildCdnUrl(targetChat, m.id),
        size
      });
    }
    items.sort((a, b) => {
      const an = (a.number !== null && !isNaN(a.number)) ? a.number : 999999;
      const bn = (b.number !== null && !isNaN(b.number)) ? b.number : 999999;
      return an - bn || a.msgId - b.msgId;
    });
    return res.json({ ok: true, scanned: span, found: items.length, items });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[MangaSetu Bridge v2.4.4] Listening on port ${PORT}`);
});
