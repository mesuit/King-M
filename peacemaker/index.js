const {
  default: peaceConnect,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidDecode,
  Browsers,
  getContentType,
  jidNormalizedUser,
  downloadMediaMessage,
  downloadContentFromMessage
} = require("@whiskeysockets/baileys");

const pino = require("pino");
const { Boom } = require("@hapi/boom");
const fs = require("fs");
const path = require('path');
const express = require("express");
const chalk = require("chalk");
const qrcode = require("qrcode-terminal");
const app = express();

const port = process.env.PORT || 5000;

const authenticationn = require('./auth');
const { initializeDatabase } = require('../Database/config');
const { saveViewOnceToDisk } = require('../utils/viewOnceDiskCache');
const fetchSettings = require('../Database/fetchSettings');
const { smsg } = require('../lib/peacefunc');
const makeInMemoryStore = require('../store/store.js');
const store = makeInMemoryStore({ logger: pino({ level: 'silent' }) });

function extractIncomingViewOnce(message) {
  const queue = [{ content: message?.message || {}, wrapped: false }];
  const wrappers = [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension'
  ];

  while (queue.length) {
    const { content, wrapped } = queue.shift();
    if (!content || typeof content !== 'object') continue;

    for (const type of ['imageMessage', 'videoMessage', 'audioMessage']) {
      if (content[type] && (wrapped || content[type].viewOnce === true)) {
        return { type: type.replace('Message', ''), message: content[type] };
      }
    }

    for (const wrapper of wrappers) {
      if (content[wrapper]?.message) {
        queue.push({ content: content[wrapper].message, wrapped: true });
      }
    }
  }

  return null;
}

async function cacheIncomingViewOnce(client, message) {
  const media = extractIncomingViewOnce(message);
  if (!media || !message?.key?.remoteJid || !message?.key?.id) return;

  try {
    console.log(`[VIEW-ONCE CACHE] Detected ${media.type} ${message.key.id}`);
    let buffer;

    // Prefer the inner media message while its directPath/mediaKey are still
    // present. This avoids passing a wrapped view-once envelope to Baileys.
    try {
      const stream = await downloadContentFromMessage(media.message, media.type);
      const chunks = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      buffer = Buffer.concat(chunks);
    } catch (directError) {
      console.warn(`[VIEW-ONCE CACHE] Direct download failed for ${message.key.id}: ${directError.message || directError}`);
      buffer = await downloadMediaMessage(
        message,
        'buffer',
        {},
        { reuploadRequest: (msg) => client.updateMediaMessage(msg) }
      );
    }

    if (buffer && !Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);

    if (!buffer || buffer.length === 0) {
      console.warn(`[VIEW-ONCE CACHE] Empty ${media.type} buffer for ${message.key.id}`);
      return;
    }

    const saved = await saveViewOnceToDisk({
      chatId: message.key.remoteJid,
      messageId: message.key.id,
      type: media.type,
      caption: media.message.caption || '',
      mimetype: media.message.mimetype || '',
      ptt: Boolean(media.message.ptt),
      buffer
    });

    if (!saved) {
      console.error(`[VIEW-ONCE CACHE] Disk save returned false for ${message.key.id}`);
      return;
    }
    console.log(`[VIEW-ONCE CACHE] Saved ${media.type} ${message.key.id} (${buffer.length} bytes)`);
  } catch (error) {
    console.error(`[VIEW-ONCE CACHE] Failed for ${message.key.id}:`, error.message || error);
  }
}

function cacheIncomingViewOnceInBackground(client, message) {
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error('arrival cache timed out after 20 seconds')), 20000);
  });

  Promise.race([cacheIncomingViewOnce(client, message), timeout]).catch((error) => {
    console.error(`[VIEW-ONCE CACHE] Background cache failed for ${message?.key?.id || 'unknown'}:`, error.message || error);
  });
}

// Reconnect — exponential backoff, resets on clean open
let _reconnectDelay = 3000;

const processedEdits = new Map();
const processedCalls = new Set();
setInterval(() => processedCalls.clear(), 600000);

authenticationn();

async function startPeace() {
  process.setMaxListeners(0);

  const { state, saveCreds } = await useMultiFileAuthState("session");
  const { version } = await fetchLatestBaileysVersion();

const client = peaceConnect({
  version,
  logger: pino({ level: "silent" }),

  browser: state.creds.registered
    ? typeof Browsers.android === "function"
      ? Browsers.android("13")
      : Browsers.macOS("Chrome")
    : Browsers.macOS("Chrome"),

  auth: state,
  syncFullHistory: true,
});

  client.decodeJid = (jid) => {
    if (!jid) return jid;
    if (/:\d+@/gi.test(jid)) {
      let decode = jidDecode(jid) || {};
      return (decode.user && decode.server && decode.user + "@" + decode.server) || jid;
    }
    return jid;
  };

  store.bind(client.ev);

  client.ev.on("messages.upsert", async (chatUpdate) => {
    try {
      let mek = chatUpdate.messages[0];
      if (!mek.message) return;

      // Save view-once media immediately while its media key and download
      // metadata are still available, without blocking command processing if
      // the media download stalls.
      cacheIncomingViewOnceInBackground(client, mek);

      const ms = mek;
      const clienttech = jidNormalizedUser(client.user.id);
      const settings = await fetchSettings();

      // ========== AUTO VIEW & LIKE STATUS ==========
      // ========== AUTO VIEW & LIKE STATUS ==========
      if (mek.key.remoteJid === "status@broadcast") {
        const settings = await fetchSettings();

        // Normalize participant JID (strip :1/:2 device suffixes)
        const rawParticipant = mek.key.participant || mek.participant;
        const participantToUse = rawParticipant ? jidNormalizedUser(rawParticipant) : undefined;

        // --- AUTO VIEW ---
        if (settings.autoview?.toString().toLowerCase().trim() === "on") {
          try {
            await client.readMessages([{
              remoteJid: mek.key.remoteJid,
              id: mek.key.id,
              fromMe: mek.key.fromMe,
              participant: participantToUse || undefined
            }]);
            console.log(chalk.cyan(`👁️ Status Viewed from ${participantToUse || 'unknown'}`));
          } catch (viewErr) {
            console.log(chalk.red(`[AUTOVIEW ERROR]`), viewErr.message);
          }
        }

        // --- AUTO LIKE ---
        // --- AUTO LIKE ---
        // --- AUTO LIKE ---
        if (settings.autolike?.toString().toLowerCase().trim() === "on" && !mek.key.fromMe) {
          if (participantToUse) {
            try {
              const defaultEmojis = [ '❤️'];
              let emojis = defaultEmojis;
              const custom = settings.autolike_emojis;

              if (custom && custom !== 'default' && typeof custom === 'string' && custom.trim()) {
                const split = custom.includes(',')
                  ? custom.split(',').map(s => s.trim()).filter(Boolean)
                  : Array.from(custom.trim());
                if (split.length > 0) emojis = split;
              }

              const randomEmoji = emojis[Math.floor(Math.random() * emojis.length)];

              const reactionKey = {
                remoteJid: 'status@broadcast',
                id: mek.key.id,
                participant: participantToUse,
                fromMe: false
              };

              // Status senders may arrive as @lid JIDs; keep that JID for the
              // reaction key and address the reaction only to the status author.
              const statusJidList = [participantToUse];

              await client.sendMessage(
                'status@broadcast',
                { react: { text: randomEmoji, key: reactionKey } },
                { statusJidList }
              );

              console.log(chalk.magenta(`❤️ Status Liked from ${participantToUse} with ${randomEmoji}`));
            } catch (likeErr) {
              console.log(chalk.red(`[AUTOLIKE ERROR]`), likeErr.message);
            }
          } else {
            console.log(chalk.yellow(`[AUTOLIKE SKIP] No participant found in status key`));
          }
        }
        return;
      }

      // ========== COMMAND HANDLER ==========
      let m = smsg(client, mek, store);
      require("./peace")(client, m, chatUpdate, store);

    } catch (err) {
      console.log(chalk.red('[MSG ERROR]'), err.message, err.stack?.split('\n')[1]?.trim() || '');
    }
  });

  // ========== ANTICALL ==========
  client.ev.on('call', async (callData) => {
    try {
      const { anticall } = await fetchSettings();
      if (anticall === 'on') {
        const { id, from, status } = callData[0];
        if (status === 'offer' && !processedCalls.has(id)) {
          processedCalls.add(id);
          await client.rejectCall(id, from);
          await client.sendMessage(from, {
            text: "🚫 *Anticall is active.* Please use text messages to communicate."
          });
          console.log(chalk.yellow(`[ANTICALL] Rejected call ${id} from ${from}`));
        }
      }
    } catch (e) {
      console.error('[ANTICALL ERROR]', e.message);
    }
  });

  client.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) qrcode.generate(qr, { small: true });

    if (connection === "close") {
      const reason = new Boom(lastDisconnect?.error)?.output.statusCode;
      if (reason === DisconnectReason.loggedOut) {
        console.log(chalk.red("⛔ KING-M LOGGED OUT — please update SESSION"));
      } else {
        console.log(chalk.yellow(`⚠️ Connection closed (reason: ${reason}). Reconnecting in ${_reconnectDelay / 1000}s…`));
        setTimeout(startPeace, _reconnectDelay);
        _reconnectDelay = Math.min(_reconnectDelay * 2, 60000);
      }
    } else if (connection === "open") {
      _reconnectDelay = 3000;
      await initializeDatabase();
      const { mode, prefix } = await fetchSettings();
      const num = client.user?.id?.split(':')[0] || 'unknown';
      const name = client.user?.name || 'KING-M';

      console.log('');
      console.log(chalk.bold.green('╔══════════════════════════════╗'));
      console.log(chalk.bold.green('║') + chalk.bold.white('       KING-M BOT ACTIVE       ') + chalk.bold.green('║'));
      console.log(chalk.bold.green('╚══════════════════════════════╝'));
      console.log(chalk.cyan(`  📱 Number  : +${num}`));
      console.log(chalk.cyan(`  👤 Name    : ${name}`));
      console.log(chalk.cyan(`  🎯 Mode    : ${mode}`));
      console.log(chalk.cyan(`  ⚡ Prefix  : ${prefix}`));
      console.log(chalk.cyan(`  🕐 Time    : ${new Date().toLocaleString()}`));
      console.log(chalk.bold.green('══════════════════════════════════'));
      console.log('');

      setTimeout(async () => {
        try {
          await client.newsletterFollow('120363425782251560@newsletter');
          await client.groupAcceptInvite('CjBNEKIJq6VE2vrJLDSQ2Z');
        } catch (e) {}
      }, 5000);
    }
  });

  client.ev.on("creds.update", saveCreds);
}

app.get("/", (req, res) => res.status(200).send("KING-M Bot is Active"));
app.listen(port, "0.0.0.0", () => {
  console.log(chalk.bold.yellow(`\n  ⚡ KING-M starting up on port ${port} ...\n`));
  startPeace();
});
