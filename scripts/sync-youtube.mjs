#!/usr/bin/env node
/**
 * Синхронизира ВСИЧКИ видеа (450+), плейлисти, текстове от описанията
 * и профилната снимка от YouTube канала @burentrun чрез YouTube Data API v3.
 *
 * Използване:
 *   YOUTUBE_API_KEY="AIza..." node scripts/sync-youtube.mjs
 *
 * Опции:
 *   --download-icon   Изтегля профилната снимка от YouTube в assets/icon.png,
 *                     adaptive-icon.png, splash.png и favicon.png
 *   --handle @name    Сменя YouTube handle (по подразбиране @burentrun)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CATALOG_PATH = path.join(ROOT_DIR, 'assets', 'data', 'catalog.json');
const NEW_VIDEOS_PATH = path.join(ROOT_DIR, 'scripts', 'new-videos.json');
const ASSETS_DIR = path.join(ROOT_DIR, 'assets');

const API_BASE = 'https://www.googleapis.com/youtube/v3';
const API_KEY = process.env.YOUTUBE_API_KEY;
const args = process.argv.slice(2);
const DOWNLOAD_ICON = args.includes('--download-icon');
const handleIdx = args.indexOf('--handle');
const CHANNEL_HANDLE = (handleIdx !== -1 && args[handleIdx + 1]) || process.env.YOUTUBE_CHANNEL_HANDLE || '@burentrun';
const CHANNEL_ID_ENV = process.env.YOUTUBE_CHANNEL_ID || '';

if (!API_KEY) {
  console.error('❌ Липсва YOUTUBE_API_KEY. Задайте го като environment променлива.');
  console.error('   Пример (PowerShell): $env:YOUTUBE_API_KEY="AIza..."; npm.cmd run sync');
  process.exit(1);
}

async function apiGet(endpoint, params) {
  const url = new URL(`${API_BASE}/${endpoint}`);
  url.searchParams.set('key', API_KEY);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      url.searchParams.set(k, String(v));
    }
  }
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`YouTube API грешка (${res.status}) при ${endpoint}: ${body}`);
  }
  return res.json();
}

function parseIsoDuration(iso = '') {
  const match = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return { formatted: '', seconds: 0 };
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  const total = hours * 3600 + minutes * 60 + seconds;
  const pad = (n) => String(n).padStart(2, '0');
  const formatted = hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
  return { formatted, seconds: total };
}

/**
 * Изчиства и извлича текста на песента от описанието на YouTube видеото.
 * Премахва чести служебни редове (хаштагове, линкове за абониране, разделители),
 * но запазва строфите и структурата на текста.
 */
function extractLyricsFromDescription(description = '') {
  if (!description || !description.trim()) return '';

  const normalized = description.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const lines = normalized.split('\n');

  const markerRegex = /^(?:текст(?:\s+на\s+песента)?|lyrics?|текст\s*и\s*музика)\s*[:\-–—]?\s*$/i;
  let startIndex = 0;
  for (let i = 0; i < lines.length; i++) {
    if (markerRegex.test(lines[i].trim())) {
      startIndex = i + 1;
      break;
    }
  }

  const noiseLineRegex = [
    /^https?:\/\/\S+$/i,
    /^(?:#[^\s#]+\s*)+$/,
    /^[=\-_*~•·]{4,}$/,
    /^(?:©|℗|all rights reserved|всички права запазени)/i,
    /^(?:абонирайте се|subscribe|подкрепете|follow us|последвайте)/i,
  ];

  const cleaned = lines
    .slice(startIndex)
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      return !noiseLineRegex.some((rx) => rx.test(trimmed));
    });

  // Премахване на излишни празни редове в началото, края и повече от 2 поредни
  const collapsed = [];
  let blankStreak = 0;
  for (const line of cleaned) {
    if (line.trim() === '') {
      blankStreak += 1;
      if (blankStreak <= 1) collapsed.push('');
    } else {
      blankStreak = 0;
      collapsed.push(line.trimEnd());
    }
  }

  return collapsed.join('\n').trim();
}

function pickBestThumbnail(thumbnails = {}) {
  return (
    thumbnails.maxres?.url ||
    thumbnails.standard?.url ||
    thumbnails.high?.url ||
    thumbnails.medium?.url ||
    thumbnails.default?.url ||
    ''
  );
}

async function fetchChannel() {
  const params = CHANNEL_ID_ENV
    ? { part: 'snippet,contentDetails,statistics', id: CHANNEL_ID_ENV }
    : { part: 'snippet,contentDetails,statistics', forHandle: CHANNEL_HANDLE.replace(/^@/, '') };

  const data = await apiGet('channels', params);
  const channel = data.items?.[0];
  if (!channel) {
    throw new Error(`Не е намерен YouTube канал за ${CHANNEL_ID_ENV || CHANNEL_HANDLE}`);
  }
  return channel;
}

async function fetchAllPlaylistItems(playlistId) {
  const items = [];
  let pageToken = '';
  do {
    const data = await apiGet('playlistItems', {
      part: 'snippet,contentDetails',
      playlistId,
      maxResults: 50,
      pageToken,
    });
    if (Array.isArray(data.items)) {
      items.push(...data.items);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return items;
}

async function fetchAllPlaylists(channelId) {
  const playlists = [];
  let pageToken = '';
  do {
    const data = await apiGet('playlists', {
      part: 'snippet,contentDetails',
      channelId,
      maxResults: 50,
      pageToken,
    });
    if (Array.isArray(data.items)) {
      playlists.push(...data.items);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return playlists;
}

async function fetchVideoDetails(videoIds) {
  const map = new Map();
  const batchSize = 50;
  for (let i = 0; i < videoIds.length; i += batchSize) {
    const chunk = videoIds.slice(i, i + batchSize);
    const data = await apiGet('videos', {
      part: 'snippet,contentDetails,statistics',
      id: chunk.join(','),
    });
    for (const v of data.items || []) {
      map.set(v.id, v);
    }
  }
  return map;
}

async function downloadAvatarAsIcons(avatarUrl) {
  if (!avatarUrl) {
    console.warn('⚠️ Каналът няма наличен URL на профилна снимка.');
    return;
  }
  // Вземаме максимално висока резолюция на YouTube аватара (s1024-c-k-c0x00ffffff-no-rj)
  const highResUrl = avatarUrl.replace(/=s\d+-/, '=s1024-');
  console.log(`🖼️ Изтегляне на профилната снимка от YouTube: ${highResUrl}`);
  const res = await fetch(highResUrl);
  if (!res.ok) {
    throw new Error(`Грешка при изтегляне на аватара: HTTP ${res.status}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  await fs.mkdir(ASSETS_DIR, { recursive: true });

  // Запазваме оригинала и го конвертираме в реални PNG файлове (Expo/Google Play изискват PNG).
  const sourcePath = path.join(ASSETS_DIR, 'avatar-source.jpg');
  await fs.writeFile(sourcePath, buffer);

  if (process.platform !== 'win32') {
    console.warn('⚠️ Автоматичната PNG конвертация е налична само на Windows.');
    console.warn('   Конвертирайте assets/avatar-source.jpg в icon.png, adaptive-icon.png, splash.png (1024x1024) и favicon.png ръчно.');
    return;
  }

  const psScript = `
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile('${sourcePath.replace(/'/g, "''")}')
function Save-Png($name, $size) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.DrawImage($src, 0, 0, $size, $size)
  $bmp.Save((Join-Path '${ASSETS_DIR.replace(/'/g, "''")}' $name), [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
}
Save-Png 'icon.png' 1024
Save-Png 'adaptive-icon.png' 1024
Save-Png 'splash.png' 1024
Save-Png 'favicon.png' 64
$src.Dispose()
`;
  execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript], { stdio: 'inherit' });
  console.log('✅ Профилната снимка е запазена като PNG: assets/icon.png, adaptive-icon.png, splash.png, favicon.png.');
}

async function main() {
  console.log(`🔎 Извличане на канала ${CHANNEL_HANDLE}...`);
  const channel = await fetchChannel();
  const channelId = channel.id;
  const uploadsPlaylistId = channel.contentDetails?.relatedPlaylists?.uploads;
  const avatarUrl = pickBestThumbnail(channel.snippet?.thumbnails);

  if (!uploadsPlaylistId) {
    throw new Error('Липсва uploads playlist за този канал.');
  }

  if (DOWNLOAD_ICON) {
    await downloadAvatarAsIcons(avatarUrl);
  }

  // Четем стария каталог, за да открием новите видеа за push нотификации
  let previousIds = new Set();
  try {
    const prevRaw = await fs.readFile(CATALOG_PATH, 'utf8');
    const prevCatalog = JSON.parse(prevRaw);
    previousIds = new Set((prevCatalog.songs || []).map((s) => s.id));
  } catch {
    // първа синхронизация
  }

  console.log('📚 Зареждане на всички видеа от канала...');
  const uploadItems = await fetchAllPlaylistItems(uploadsPlaylistId);
  const videoIds = uploadItems
    .map((item) => item.contentDetails?.videoId)
    .filter(Boolean);
  console.log(`   Намерени ${videoIds.length} качени видеа.`);

  console.log('🗂️ Зареждане на плейлистите...');
  const rawPlaylists = await fetchAllPlaylists(channelId);
  const videoToPlaylists = new Map();
  const playlists = [];

  for (const pl of rawPlaylists) {
    const plItems = await fetchAllPlaylistItems(pl.id);
    for (const item of plItems) {
      const vid = item.contentDetails?.videoId;
      if (!vid) continue;
      if (!videoToPlaylists.has(vid)) videoToPlaylists.set(vid, []);
      videoToPlaylists.get(vid).push(pl.id);
    }
    playlists.push({
      id: pl.id,
      title: pl.snippet?.title || '',
      description: pl.snippet?.description || '',
      itemCount: pl.contentDetails?.itemCount || plItems.length,
      thumbnail: pickBestThumbnail(pl.snippet?.thumbnails),
    });
  }
  console.log(`   Намерени ${playlists.length} плейлисти.`);

  console.log('📝 Зареждане на пълни описания, текстове и статистики...');
  const detailsMap = await fetchVideoDetails(videoIds);

  const songs = [];
  for (const vid of videoIds) {
    const v = detailsMap.get(vid);
    if (!v) continue;
    const description = v.snippet?.description || '';
    const lyrics = extractLyricsFromDescription(description);
    const { formatted, seconds } = parseIsoDuration(v.contentDetails?.duration);
    songs.push({
      id: vid,
      title: v.snippet?.title || '',
      // Не дублираме описанието, за да остане catalog.json компактен и бърз на мобилни устройства
      description: lyrics ? '' : description,
      lyrics,
      publishedAt: v.snippet?.publishedAt || '',
      thumbnail: pickBestThumbnail(v.snippet?.thumbnails),
      duration: formatted,
      durationSeconds: seconds,
      viewCount: Number(v.statistics?.viewCount || 0),
      likeCount: Number(v.statistics?.likeCount || 0),
      playlistIds: videoToPlaylists.get(vid) || [],
      youtubeUrl: `https://www.youtube.com/watch?v=${vid}`,
    });
  }

  songs.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());

  const newVideos = previousIds.size > 0
    ? songs.filter((s) => !previousIds.has(s.id))
    : [];

  const catalog = {
    version: 1,
    updatedAt: new Date().toISOString(),
    channel: {
      id: channelId,
      handle: channel.snippet?.customUrl || CHANNEL_HANDLE,
      title: channel.snippet?.title || 'Бурен Трън',
      description: channel.snippet?.description || '',
      avatarUrl,
      subscriberCount: Number(channel.statistics?.subscriberCount || 0),
      videoCount: Number(channel.statistics?.videoCount || songs.length),
      url: `https://www.youtube.com/${channel.snippet?.customUrl || CHANNEL_HANDLE}`,
    },
    playlists,
    songs,
  };

  await fs.mkdir(path.dirname(CATALOG_PATH), { recursive: true });
  await fs.writeFile(CATALOG_PATH, JSON.stringify(catalog), 'utf8');
  await fs.writeFile(NEW_VIDEOS_PATH, JSON.stringify(newVideos, null, 2), 'utf8');

  console.log(`✅ Готово! Записани ${songs.length} песни и ${playlists.length} плейлисти в assets/data/catalog.json.`);
  if (newVideos.length > 0) {
    console.log(`🔔 Открити ${newVideos.length} нови песни: ${newVideos.map((v) => v.title).join(', ')}`);
  } else {
    console.log('ℹ️ Няма нови песни спрямо предишния каталог.');
  }
}

main().catch((err) => {
  console.error('❌ Грешка при синхронизация:', err);
  process.exit(1);
});
