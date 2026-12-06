'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CACHE_DIR = path.resolve(process.cwd(), 'view_cache');

function cacheKey(chatId, messageId) {
  return crypto
    .createHash('sha256')
    .update(`${String(chatId)}\0${String(messageId)}`)
    .digest('hex');
}

function pathsFor(chatId, messageId) {
  const key = cacheKey(chatId, messageId);
  return {
    key,
    media: path.join(CACHE_DIR, `${key}.media`),
    metadata: path.join(CACHE_DIR, `${key}.json`)
  };
}

function ensureCacheDir() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

async function saveViewOnceToDisk(data) {
  if (!data?.chatId || !data?.messageId || !Buffer.isBuffer(data.buffer) || data.buffer.length === 0) {
    return false;
  }

  ensureCacheDir();
  const files = pathsFor(data.chatId, data.messageId);
  const tempMedia = `${files.media}.${process.pid}.tmp`;
  const tempMetadata = `${files.metadata}.${process.pid}.tmp`;

  const metadata = {
    chatId: String(data.chatId),
    messageId: String(data.messageId),
    type: data.type,
    caption: data.caption || '',
    mimetype: data.mimetype || '',
    ptt: Boolean(data.ptt),
    size: data.buffer.length,
    cachedAt: new Date().toISOString()
  };

  try {
    fs.writeFileSync(tempMedia, data.buffer);
    fs.writeFileSync(tempMetadata, JSON.stringify(metadata, null, 2));
    fs.renameSync(tempMedia, files.media);
    fs.renameSync(tempMetadata, files.metadata);
    return true;
  } catch (error) {
    for (const file of [tempMedia, tempMetadata]) {
      try { fs.unlinkSync(file); } catch (_) {}
    }
    throw error;
  }
}

async function getViewOnceFromDisk(chatId, messageId) {
  if (!chatId || !messageId) return null;

  const files = pathsFor(chatId, messageId);
  try {
    const metadata = JSON.parse(fs.readFileSync(files.metadata, 'utf8'));
    const buffer = fs.readFileSync(files.media);
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    return { ...metadata, buffer };
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('[VIEW-ONCE CACHE] Disk read failed:', error.message || error);
    }
    return null;
  }
}

module.exports = {
  CACHE_DIR,
  saveViewOnceToDisk,
  getViewOnceFromDisk
};
