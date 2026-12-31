'use strict';

/**
 * Auto media download: detect social-media links posted in a group and
 * resolve them to a direct media URL, reusing the same downloader APIs
 * as the manual .tiktok / .ig / .fb / .twitter / .pin / .ytmp4 commands
 * in peacemaker/peace.js.
 */

const PLATFORMS = [
    { platform: 'tiktok', pattern: /https?:\/\/(?:www\.|vm\.|vt\.)?tiktok\.com\/\S+/i },
    { platform: 'instagram', pattern: /https?:\/\/(?:www\.)?instagram\.com\/(?:reel|reels|p|tv)\/\S+/i },
    { platform: 'facebook', pattern: /https?:\/\/(?:www\.|m\.|web\.)?(?:facebook\.com|fb\.watch|fb\.com)\/\S+/i },
    { platform: 'twitter', pattern: /https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/\S+\/status\/\S+/i },
    { platform: 'pinterest', pattern: /https?:\/\/(?:www\.)?(?:pinterest\.[a-z.]+\/pin\/\S+|pin\.it\/\S+)/i },
    { platform: 'youtube', pattern: /https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/)\S+|youtu\.be\/\S+)/i },
];

function detectSocialUrl(text) {
    if (!text || typeof text !== 'string') return null;
    for (const { platform, pattern } of PLATFORMS) {
        const match = text.match(pattern);
        if (match) return { platform, url: match[0].replace(/[)\]}>,.]+$/, '') };
    }
    return null;
}

async function fetchJson(url, timeout = 20000) {
    const axios = require('axios');
    const res = await axios.get(url, { timeout });
    return res.data;
}

// Each resolver returns { kind: 'video'|'image', url, caption } or an
// array of those (Instagram carousels), or null when every API failed.
const RESOLVERS = {
    async tiktok(url) {
        const attempts = [
            async () => {
                const d = await fetchJson(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`, 15000);
                const v = d?.data?.play || d?.data?.wmplay;
                if (v) return { url: v.startsWith('http') ? v : `https://www.tikwm.com${v}`, caption: d.data?.title || 'TikTok Video' };
            },
            async () => {
                const d = await fetchJson(`https://api.siputzx.my.id/api/d/tiktok?url=${encodeURIComponent(url)}`);
                if (d?.data?.video) return { url: d.data.video, caption: d.data.desc || 'TikTok Video' };
            },
            async () => {
                const d = await fetchJson(`https://api.agatz.xyz/api/tiktok?url=${encodeURIComponent(url)}`);
                const v = d?.data?.video_no_wm || d?.data?.video || d?.data?.play;
                if (v) return { url: v, caption: d.data?.title || 'TikTok Video' };
            },
            async () => {
                const d = await fetchJson(`https://api.dreaded.site/api/tiktok?url=${encodeURIComponent(url)}`);
                const v = d?.result?.nowm || d?.result?.video || d?.result?.play;
                if (v) return { url: v, caption: d.result?.title || 'TikTok Video' };
            },
            async () => {
                const d = await fetchJson(`https://api.bk9.dev/download/tiktok?url=${encodeURIComponent(url)}`);
                if (d?.status && d?.BK9?.BK9) return { url: d.BK9.BK9, caption: d.BK9.desc || 'TikTok Video' };
            },
        ];
        for (const attempt of attempts) {
            try { const r = await attempt(); if (r?.url) return { kind: 'video', ...r }; } catch (_) {}
        }
        return null;
    },

    async instagram(url) {
        try {
            const { igdl } = require('ruhend-scraper');
            const data = await igdl(url);
            const items = (data?.data || []).filter((i) => i?.url).slice(0, 5);
            if (items.length) {
                return items.map((i) => ({
                    kind: /\.mp4($|\?)/i.test(i.url) ? 'video' : 'image',
                    url: i.url,
                    caption: 'Instagram',
                }));
            }
        } catch (_) {}
        try {
            const d = await fetchJson(`https://api.bk9.dev/download/instagram?url=${encodeURIComponent(url)}`);
            if (d?.status && d?.data?.url) return { kind: 'video', url: d.data.url, caption: 'Instagram' };
        } catch (_) {}
        return null;
    },

    async facebook(url) {
        const attempts = [
            async () => {
                const d = await fetchJson(`https://api.bk9.dev/download/fb?url=${encodeURIComponent(url)}`, 15000);
                const v = d?.BK9?.hd || d?.BK9?.sd;
                if (v) return { url: v, caption: d.BK9.title || 'Facebook Video' };
            },
            async () => {
                const d = await fetchJson(`https://api.agatz.xyz/api/facebook?url=${encodeURIComponent(url)}`, 15000);
                const v = d?.data?.VideoHD || d?.data?.VideoSD;
                if (v) return { url: v, caption: d.data.title || 'Facebook Video' };
            },
            async () => {
                const d = await fetchJson(`https://api.ryzendesu.vip/api/downloader/facebook?url=${encodeURIComponent(url)}`, 15000);
                const v = d?.data?.video_hd || d?.data?.video_sd;
                if (v) return { url: v, caption: d.data.title || 'Facebook Video' };
            },
        ];
        for (const attempt of attempts) {
            try { const r = await attempt(); if (r?.url) return { kind: 'video', ...r }; } catch (_) {}
        }
        return null;
    },

    async twitter(url) {
        try {
            const d = await fetchJson(`https://api.bk9.dev/download/twitter-2?url=${encodeURIComponent(url)}`);
            const v = d?.result?.video_hd || d?.result?.video_sd || d?.result?.url;
            if (d?.status && v) return { kind: 'video', url: v, caption: 'Twitter/X Video' };
        } catch (_) {}
        return null;
    },

    async pinterest(url) {
        try {
            const d = await fetchJson(`https://api.bk9.dev/download/pinterest?url=${encodeURIComponent(url)}`);
            const media = Array.isArray(d?.BK9) ? d.BK9 : [];
            const video = media.find((i) => i?.url?.includes('.mp4'));
            const image = media.find((i) => i?.url?.includes('.jpg'));
            if (video) return { kind: 'video', url: video.url, caption: 'Pinterest' };
            if (image) return { kind: 'image', url: image.url, caption: 'Pinterest' };
        } catch (_) {}
        return null;
    },

    async youtube(url) {
        const attempts = [
            `https://api.vreden.my.id/api/v1/download/youtube/video?url=${encodeURIComponent(url)}&quality=720`,
            `https://api.agatz.xyz/api/ytmp4?url=${encodeURIComponent(url)}`,
            `https://api.siputzx.my.id/api/d/ytmp4?url=${encodeURIComponent(url)}`,
            `https://api.dreaded.site/api/ytdl/video?url=${encodeURIComponent(url)}`,
            `https://api.ryzendesu.vip/api/downloader/ytmp4?url=${encodeURIComponent(url)}`,
        ];
        for (const api of attempts) {
            try {
                const d = await fetchJson(api);
                const u = d?.result?.download?.url || d?.data?.download?.url
                    || d?.data?.url || d?.result?.url || d?.url;
                if (u && typeof u === 'string' && u.startsWith('http')) {
                    return { kind: 'video', url: u, caption: 'YouTube Video' };
                }
            } catch (_) {}
        }
        return null;
    },
};

async function downloadSocialMedia(platform, url) {
    const resolver = RESOLVERS[platform];
    if (!resolver) return null;
    const result = await resolver(url);
    if (!result) return null;
    return Array.isArray(result) ? result : [result];
}

module.exports = { detectSocialUrl, downloadSocialMedia, PLATFORMS };
