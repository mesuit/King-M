'use strict';

/**
 * View-once media retrieval (.vv / .vv2).
 *
 * Why the old inline code failed: it only recognised
 * viewOnceMessageV2 / viewOnceMessageV2Extension, so a plain
 * viewOnceMessage, a view-once inside a disappearing (ephemeral) chat, or
 * one wrapped in deviceSentMessage fell through to "No media found".
 * Quoted messages can also arrive with the media fields stripped, and
 * media URLs expire — both need a fallback (original message from the
 * store, then a re-upload request to the sender's device).
 */

const WRAPPERS = [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'deviceSentMessage',
    'documentWithCaptionMessage',
];

const MEDIA_KINDS = {
    imageMessage: 'image',
    videoMessage: 'video',
    audioMessage: 'audio',
};

/**
 * Peel wrappers off a message content object until the inner media
 * message is found.
 *
 * Accepts a full message content, e.g.
 *   { ephemeralMessage: { message: { viewOnceMessageV2: { message:
 *       { imageMessage: { url, mediaKey, caption } } } } } }
 * and returns { kind, mediaType, media, caption, mimetype, ptt },
 * or null when there is no image/video/audio inside.
 */
function unwrapViewOnceMedia(content) {
    let node = content;
    for (let depth = 0; depth < 10 && node && typeof node === 'object'; depth++) {
        for (const mediaType of Object.keys(MEDIA_KINDS)) {
            const media = node[mediaType];
            if (media && typeof media === 'object') {
                return {
                    kind: MEDIA_KINDS[mediaType],
                    mediaType,
                    media,
                    caption: media.caption || '',
                    mimetype: media.mimetype || '',
                    ptt: !!media.ptt,
                };
            }
        }
        const wrapper = WRAPPERS.find((key) => node[key] && typeof node[key] === 'object');
        if (!wrapper) return null;
        node = node[wrapper].message;
    }
    return null;
}

function hasUsableMedia(media) {
    if (!media || typeof media !== 'object') return false;
    // A URL alone is not enough: the file is encrypted, so without the
    // mediaKey the download dies inside key derivation ("Cannot read
    // properties of null (reading 'length')"). Quoted view-once copies
    // often keep the URL but strip the key — those must fall through
    // to the stored original instead of being treated as usable.
    if (!media.url && !media.directPath) return false;
    const key = media.mediaKey;
    return !!(key && key.length);
}

const debug = (...args) => {
    if (process.env.VV_DEBUG) console.log('[VV-DEBUG]', ...args);
};

function describeMedia(label, unwrapped) {
    if (!unwrapped) { debug(label, 'no media inside'); return; }
    const { kind, media } = unwrapped;
    debug(label, kind,
        'url=' + !!media.url,
        'directPath=' + !!media.directPath,
        'mediaKeyLen=' + (media.mediaKey ? media.mediaKey.length : 0),
        'usable=' + hasUsableMedia(media));
}

// Fields smsg (lib/peacefunc.js) adds on top of the quoted content;
// strip them before rebuilding a message content object from m.quoted.
const SMSG_FIELDS = [
    'mtype', 'id', 'chat', 'isBaileys', 'sender', 'fromMe', 'text',
    'mentionedJid', 'getQuotedObj', 'getQuotedMessage', 'fakeObj',
    'delete', 'copyNForward', 'download',
];

function quotedCandidates(m) {
    const candidates = [];
    const quoted = m && m.quoted;
    if (!quoted) return candidates;
    // Original quotedMessage, exactly as it arrived.
    if (quoted.fakeObj && quoted.fakeObj.message) candidates.push(quoted.fakeObj.message);
    // Rebuilt from the smsg shape: m.quoted is the inner content of
    // quoted.mtype (for view-once that is { message: { imageMessage } }).
    if (quoted.mtype) {
        const inner = { ...quoted };
        for (const field of SMSG_FIELDS) delete inner[field];
        candidates.push({ [quoted.mtype]: inner });
    }
    if (quoted.message) candidates.push(quoted.message);
    return candidates;
}

async function storedCandidates(m, store) {
    const candidates = [];
    const quoted = m && m.quoted;
    if (!quoted || !quoted.id) return candidates;
    if (store && typeof store.loadMessage === 'function') {
        const jids = [...new Set([quoted.chat, m.chat].filter(Boolean))];
        for (const jid of jids) {
            try {
                const original = await store.loadMessage(jid, quoted.id);
                if (original && original.message) candidates.push(original.message);
            } catch (_) { /* fall through to the next source */ }
        }
    }
    // LID/PN duality: the original may be stored under a different JID
    // bucket than the quoted chat (self-chat and groups especially),
    // so scan every bucket for the message id.
    if (!candidates.length && store && store.messages && typeof store.messages === 'object') {
        for (const bucket of Object.values(store.messages)) {
            const original = bucket && bucket[quoted.id];
            if (original && original.message) { candidates.push(original.message); break; }
        }
    }
    if (!candidates.length && typeof quoted.getQuotedObj === 'function') {
        try {
            const original = await quoted.getQuotedObj();
            if (original && original.message) candidates.push(original.message);
        } catch (_) { /* no stored original available */ }
    }
    return candidates;
}

const silentLogger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    child() { return silentLogger; },
};

/**
 * Retrieve the media behind a quoted (view-once) message.
 *
 * Returns { buffer, kind, caption, mimetype, ptt }, or null when the
 * quoted message holds no image/video/audio at all. Throws only when
 * media was found but every download path failed, so callers can reply
 * "expired" accurately instead of "no media found".
 *
 * `deps` exists for offline tests: { downloadContentFromMessage,
 * downloadMediaMessage }.
 */
async function retrieveViewOnceMedia(client, m, store, deps = {}) {
    if (!m || !m.quoted) return null;

    // Collect every copy we can find (quoted first, then the stored
    // original), usable ones first. A stripped quoted copy must not
    // shadow a complete stored one, and one failed download must not
    // stop us trying the next copy.
    const copies = [];
    for (const candidate of quotedCandidates(m)) {
        const unwrapped = unwrapViewOnceMedia(candidate);
        describeMedia('quoted candidate:', unwrapped);
        if (unwrapped) copies.push(unwrapped);
    }
    for (const candidate of await storedCandidates(m, store)) {
        const unwrapped = unwrapViewOnceMedia(candidate);
        describeMedia('stored candidate:', unwrapped);
        if (unwrapped) copies.push(unwrapped);
    }
    if (!copies.length) return null;
    copies.sort((a, b) => Number(hasUsableMedia(b.media)) - Number(hasUsableMedia(a.media)));
    const found = copies[0];

    const { kind, mediaType, media, caption, mimetype, ptt } = found;
    const downloadContent = deps.downloadContentFromMessage
        || require('wolfsocket').downloadContentFromMessage;
    const downloadMedia = deps.downloadMediaMessage
        || require('wolfsocket').downloadMediaMessage;

    let lastError;
    for (const copy of copies) {
        if (!hasUsableMedia(copy.media)) continue;
        try {
            const stream = await downloadContent(copy.media, copy.kind);
            const chunks = [];
            for await (const chunk of stream) chunks.push(chunk);
            const buffer = Buffer.concat(chunks);
            if (buffer.length) {
                return { buffer, kind: copy.kind, caption: copy.caption, mimetype: copy.mimetype, ptt: copy.ptt };
            }
            lastError = new Error('Downloaded media was empty');
        } catch (err) {
            debug('downloadContent failed:', err && err.message);
            lastError = err;
        }
    }

    // Expired URL (or no URL at all): ask the sender's device to
    // re-upload. downloadMediaMessage only re-uploads on 404/410 and
    // needs a logger in ctx, and it refuses media with no URL before
    // it can re-upload — so request the re-upload ourselves first in
    // that case. The message is normalised to the inner media type
    // because wolfsocket does not unwrap deviceSentMessage.
    const waMsg = {
        key: {
            remoteJid: m.quoted.chat || m.chat,
            id: m.quoted.id,
            fromMe: !!m.quoted.fromMe,
            ...(m.quoted.sender ? { participant: m.quoted.sender } : {}),
        },
        message: { [mediaType]: media },
    };
    // Re-upload needs the mediaKey to encrypt the retry request. A
    // completely stripped copy (no URL, no key) can never be recovered
    // from here — WhatsApp does this to view-once media sent by the
    // bot's own account, which linked devices are not allowed to open.
    // Fail with a clear reason instead of crashing inside the library.
    if (!media.mediaKey || !media.mediaKey.length) {
        const err = new Error('View-once media was not delivered to this linked device (no URL or media key).');
        err.code = 'VV_NOT_DELIVERED';
        throw err;
    }
    const reuploadRequest = client && typeof client.updateMediaMessage === 'function'
        ? client.updateMediaMessage.bind(client)
        : undefined;
    try {
        let target = waMsg;
        if (!media.url && !media.directPath) {
            if (!reuploadRequest) throw lastError || new Error('Media has no download URL');
            target = await reuploadRequest(waMsg);
        }
        const buffer = await downloadMedia(target, 'buffer', {}, {
            reuploadRequest,
            logger: silentLogger,
        });
        if (buffer && buffer.length) return { buffer, kind, caption, mimetype, ptt };
        throw new Error('Downloaded media was empty');
    } catch (err) {
        debug('reupload/downloadMedia failed:', err && err.message, err && err.stack && err.stack.split('\n')[1]);
        throw lastError && err === lastError ? err : (err || lastError);
    }
}

const VIEW_ONCE_WRAPPERS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];

/** True when the message content carries view-once media (any wrapper depth). */
function isViewOnceMessage(content) {
    let node = content;
    for (let depth = 0; depth < 10 && node && typeof node === 'object'; depth++) {
        if (VIEW_ONCE_WRAPPERS.some((key) => node[key] && typeof node[key] === 'object')) return true;
        const wrapper = WRAPPERS.find((key) => node[key] && typeof node[key] === 'object');
        if (!wrapper) return false;
        node = node[wrapper].message;
    }
    return false;
}

/**
 * Retrieve view-once media straight from an incoming message (autovv),
 * without needing a quoted command. Same result shape as
 * retrieveViewOnceMedia.
 */
async function retrieveDirectViewOnce(client, mek, deps = {}) {
    if (!mek || !mek.message || !mek.key) return null;
    const m = {
        chat: mek.key.remoteJid,
        quoted: {
            id: mek.key.id,
            chat: mek.key.remoteJid,
            sender: mek.key.participant || mek.key.remoteJid,
            fromMe: !!mek.key.fromMe,
            fakeObj: { message: mek.message },
        },
    };
    return retrieveViewOnceMedia(client, m, null, deps);
}

module.exports = { retrieveViewOnceMedia, retrieveDirectViewOnce, isViewOnceMessage, unwrapViewOnceMedia, hasUsableMedia };
