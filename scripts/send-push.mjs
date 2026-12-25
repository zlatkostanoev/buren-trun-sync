#!/usr/bin/env node
/**
 * Изпраща Expo Push известия за новооткритите песни в scripts/new-videos.json.
 *
 * Изисква:
 *   - scripts/new-videos.json (генериран от sync-youtube.mjs)
 *   - PUSH_TOKENS_URL (JSON масив от Expo Push токени, напр. от Cloudflare Worker / KV)
 *     ИЛИ локален файл scripts/push-tokens.json за тестове.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NEW_VIDEOS_PATH = path.join(__dirname, 'new-videos.json');
const LOCAL_TOKENS_PATH = path.join(__dirname, 'push-tokens.json');
const EXPO_PUSH_ENDPOINT = 'https://exp.host/--/api/v2/push/send';

async function loadNewVideos() {
  try {
    const raw = await fs.readFile(NEW_VIDEOS_PATH, 'utf8');
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function loadTokens() {
  const url = process.env.PUSH_TOKENS_URL;
  if (url) {
    const headers = {};
    if (process.env.PUSH_TOKENS_SECRET) {
      headers.Authorization = `Bearer ${process.env.PUSH_TOKENS_SECRET}`;
    }
    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(`Неуспешно зареждане на push токени: HTTP ${res.status}`);
    }
    const data = await res.json();
    return Array.isArray(data) ? data : data.tokens || [];
  }

  try {
    const raw = await fs.readFile(LOCAL_TOKENS_PATH, 'utf8');
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function sendBatch(messages) {
  const res = await fetch(EXPO_PUSH_ENDPOINT, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Accept-encoding': 'gzip, deflate',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(messages),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Expo Push API грешка (${res.status}): ${txt}`);
  }
  return res.json();
}

async function main() {
  const newVideos = await loadNewVideos();
  if (newVideos.length === 0) {
    console.log('ℹ️ Няма нови видеа за известяване.');
    return;
  }

  const tokens = (await loadTokens()).filter(
    (t) => typeof t === 'string' && t.startsWith('ExponentPushToken['),
  );
  if (tokens.length === 0) {
    console.log('ℹ️ Няма регистрирани Expo Push токени. Пропускане на изпращането.');
    return;
  }

  // Пращаме известие за най-новото видео (или до 3 при пакетно качване)
  const videosToNotify = newVideos.slice(0, 3);
  for (const video of videosToNotify) {
    const messages = tokens.map((to) => ({
      to,
      sound: 'default',
      channelId: 'new-releases',
      title: 'Бурен Трън • Нова песен',
      body: video.title,
      data: {
        songId: video.id,
        youtubeUrl: video.youtubeUrl,
      },
    }));

    // Expo Push API приема до 100 съобщения на заявка
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      await sendBatch(chunk);
    }
    console.log(`🔔 Изпратено известие до ${tokens.length} устройства за: ${video.title}`);
  }
}

main().catch((err) => {
  console.error('❌ Грешка при изпращане на push известия:', err);
  process.exit(1);
});
