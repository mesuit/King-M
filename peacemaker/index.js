const {
  default: peaceConnect,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidDecode,
  getContentType,
  jidNormalizedUser,
  Browsers
} = require("wolfsocket");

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
const fetchSettings = require('../Database/fetchSettings');
const { smsg } = require('../lib/peacefunc');
const makeInMemoryStore = require('../store/store.js');
const { isViewOnceMessage, retrieveDirectViewOnce } = require('../lib/viewonce');
const { detectSocialUrl, downloadSocialMedia } = require('../lib/automedia');
const store = makeInMemoryStore({ logger: pino({ level: 'silent' }) });

// Reconnect — exponential backoff, resets on clean open
let _reconnectDelay = 3000;

const processedEdits = new Map();
const processedCalls = new Set();
const processedAuto = new Set();
setInterval(() => processedAuto.clear(), 600000);
setInterval(() => processedCalls.clear(), 600000);

authenticationn();

async function startPeace() {
  process.setMaxListeners(0);

  const { state, saveCreds } = await useMultiFileAuthState("session");
  const { version } = await fetchLatestBaileysVersion();

  const client = peaceConnect({
    version,
    logger: pino({ level: "silent" }),
    // Android companion identity: WhatsApp withholds view-once media
    // from web-class linked devices (quoted copies arrive with an
    // empty mediaKey, so .vv can never download them). Connecting as
    // Android makes view-once arrive with full content. The same
    // session works under either identity — pair first, then run
    // Android. Set BROWSER_IDENTITY=web to pair as web if Android
    // pairing is rejected (e.g. some Business accounts), then switch
    // back to Android and restart.
    browser: process.env.BROWSER_IDENTITY === 'web'
      ? Browsers.macOS('Chrome')
      : Browsers.android('13'),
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
              const defaultEmojis = ['🗿', '✨', '✅', '🔥', '❤️'];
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

      // ========== AUTO VIEW-ONCE + AUTO MEDIA ==========
      const isGroupChat = mek.key.remoteJid.endsWith('@g.us');
      const isPrivateChat = mek.key.remoteJid.endsWith('@s.whatsapp.net')
        || mek.key.remoteJid.endsWith('@lid');
      const settingOn = (v) => v?.toString().toLowerCase().trim() === 'on';

      if ((isGroupChat || isPrivateChat)
          && !processedAuto.has(mek.key.id)) {
        // --- Auto view-once: repost the media in the same chat ---
        const autovv = isGroupChat ? settings.autovvgroup : settings.autovvprivate;
        if (!mek.key.fromMe && settingOn(autovv) && isViewOnceMessage(mek.message)) {
          processedAuto.add(mek.key.id);
          try {
            const result = await retrieveDirectViewOnce(client, mek);
            if (result) {
              const sender = mek.key.participant || mek.key.remoteJid;
              const caption = `✨ *KING M AUTO VV* ✨\n\n👤 *From:* @${sender.split('@')[0]}\n📝 *Caption:* ${result.caption || 'None'}`;
              if (result.kind === 'audio') {
                await client.sendMessage(mek.key.remoteJid, {
                  audio: result.buffer,
                  mimetype: result.mimetype || 'audio/ogg; codecs=opus',
                  ptt: result.ptt,
                }, { quoted: mek });
                await client.sendMessage(mek.key.remoteJid, { text: caption, mentions: [sender] }, { quoted: mek });
              } else {
                await client.sendMessage(mek.key.remoteJid,
                  { [result.kind]: result.buffer, caption, mentions: [sender] }, { quoted: mek });
              }
              console.log(chalk.cyan(`[AUTOVV] Retrieved view-once in ${mek.key.remoteJid}`));
            }
          } catch (err) {
            console.log(chalk.red('[AUTOVV ERROR]'), err.message);
          }
        }

        // --- Auto media: download social links posted in groups/private ---
        if ((isGroupChat || isPrivateChat) && settingOn(settings.automedia)) {
          const text = mek.message.conversation
            || mek.message.extendedTextMessage?.text
            || mek.message.imageMessage?.caption
            || mek.message.videoMessage?.caption
            || '';
          const prefix = settings.prefix || '.';
          const found = text && !(prefix && text.startsWith(prefix))
            ? detectSocialUrl(text) : null;
          if (found) {
            processedAuto.add(mek.key.id);
            try {
              await client.sendMessage(mek.key.remoteJid, { react: { text: '⏳', key: mek.key } });
              const items = await downloadSocialMedia(found.platform, found.url);
              if (!items?.length) throw new Error('No media resolved');
              for (const item of items) {
                await client.sendMessage(mek.key.remoteJid, {
                  [item.kind]: { url: item.url },
                  caption: `⬇️ *KING M AUTO MEDIA*\n\n${item.caption || ''}`.trim(),
                }, { quoted: mek });
              }
              await client.sendMessage(mek.key.remoteJid, { react: { text: '✅', key: mek.key } });
              console.log(chalk.cyan(`[AUTOMEDIA] ${found.platform} link downloaded in ${mek.key.remoteJid}`));
            } catch (err) {
              console.log(chalk.red('[AUTOMEDIA ERROR]'), err.message);
              await client.sendMessage(mek.key.remoteJid, { react: { text: '❌', key: mek.key } }).catch(() => {});
            }
          }
        }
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
