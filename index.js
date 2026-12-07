require('dotenv').config();

const { Telegraf, Markup } = require('telegraf');
const db = require('./database');

const BOT_TOKEN = process.env.BOT_TOKEN;
const BOT_USERNAME = (process.env.BOT_USERNAME || 'malikdarobot').replace(/^@/, '');
const OWNER_ID = String(process.env.OWNER_ID || '');
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;

if (!BOT_TOKEN) throw new Error('BOT_TOKEN is missing.');
if (!YOUTUBE_API_KEY) throw new Error('YOUTUBE_API_KEY is missing.');

const bot = new Telegraf(BOT_TOKEN);

const insertUser = db.prepare(`
  INSERT INTO users (user_id, username, first_name, joined_at)
  VALUES (@id, @username, @first_name, @now)
  ON CONFLICT(user_id) DO UPDATE SET
    username=excluded.username,
    first_name=excluded.first_name
`);

const insertGroup = db.prepare(`
  INSERT INTO groups_list (chat_id, title, added_at)
  VALUES (?, ?, ?)
  ON CONFLICT(chat_id) DO UPDATE SET title=excluded.title
`);

const logAction = db.prepare(`
  INSERT INTO audit_logs
  (action, actor_id, target_id, chat_id, details, created_at)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[c]));

const isOwner = ctx =>
  OWNER_ID && String(ctx.from?.id) === OWNER_ID;

const inGroup = ctx =>
  ['group', 'supergroup'].includes(ctx.chat?.type);

async function isGroupAdmin(ctx) {
  if (!inGroup(ctx) || !ctx.from) return false;

  try {
    const member = await ctx.telegram.getChatMember(
      ctx.chat.id,
      ctx.from.id
    );

    return ['creator', 'administrator'].includes(member.status);
  } catch {
    return false;
  }
}

async function requireAdmin(ctx) {
  if (isOwner(ctx) || await isGroupAdmin(ctx)) return true;

  await ctx.reply('⛔ Ye command sirf group admins use kar sakte hain.');
  return false;
}

function addControl(chatId, action) {
  db.prepare(`
    INSERT INTO controls (chat_id, action, created_at, processed)
    VALUES (?, ?, ?, 0)
  `).run(String(chatId), action, Date.now());
}

async function youtubeSearch(query) {
  const url = new URL('https://www.googleapis.com/youtube/v3/search');

  url.search = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    maxResults: '1',
    q: query,
    key: YOUTUBE_API_KEY,
    safeSearch: 'none'
  }).toString();

  const response = await fetch(url, {
    signal: AbortSignal.timeout(12000)
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const reason =
      data?.error?.errors?.[0]?.reason ||
      data?.error?.message ||
      'YouTube API error';

    throw new Error(reason);
  }

  const item = data.items?.[0];

  if (!item?.id?.videoId) return null;

  const snippet = item.snippet || {};

  return {
    videoId: item.id.videoId,
    title: snippet.title || 'Unknown title',
    artist: snippet.channelTitle || 'YouTube',
    thumbnail:
      snippet.thumbnails?.high?.url ||
      snippet.thumbnails?.medium?.url ||
      '',
    url: `https://www.youtube.com/watch?v=${item.id.videoId}`
  };
}

bot.use(async (ctx, next) => {
  if (ctx.from) {
    insertUser.run({
      id: String(ctx.from.id),
      username: ctx.from.username || '',
      first_name: ctx.from.first_name || '',
      now: Date.now()
    });
  }

  if (inGroup(ctx)) {
    insertGroup.run(
      String(ctx.chat.id),
      ctx.chat.title || 'Group',
      Date.now()
    );
  }

  if (ctx.from) {
    const banned = db.prepare(
      'SELECT 1 FROM banned_users WHERE user_id=?'
    ).get(String(ctx.from.id));

    if (banned && !isOwner(ctx)) {
      if (ctx.callbackQuery) {
        return ctx.answerCbQuery(
          'Access denied.',
          { show_alert: true }
        );
      }

      return;
    }
  }

  return next();
});

bot.start(async ctx => {
  const text =
    `🎧 <b>MALIK MUSIC</b>\n\n` +
    `Premium group music player.\n\n` +
    `1. Bot aur assistant account dono group mein add karo.\n` +
    `2. Group voice chat start karo.\n` +
    `3. /play song name bhejo.\n\n` +
    `Support: @sweetissalty`;

  await ctx.reply(text, {
    parse_mode: 'HTML',
    ...Markup.inlineKeyboard([
      [
        Markup.button.url(
          '➕ Add to Group',
          `https://t.me/${BOT_USERNAME}?startgroup=true`
        )
      ]
    ])
  });
});

bot.help(async ctx => ctx.reply(
  '🎵 <b>MALIK MUSIC COMMANDS</b>\n\n' +
  '/play song — Direct best-match playback\n' +
  '/queue — Current queue\n' +
  '/pause — Pause\n' +
  '/resume — Resume\n' +
  '/skip — Skip\n' +
  '/stop — Stop\n' +
  '/volume 1-200 — Volume\n' +
  '/clearqueue — Clear waiting tracks\n' +
  '/shuffle — Shuffle queue\n\n' +
  'Voice chat pehle se active hona chahiye.\n' +
  'Assistant account ko group mein add karke voice chat join permission do.\n' +
  'Support: @sweetissalty',
  { parse_mode: 'HTML' }
));

bot.command('play', async ctx => {
  const query = ctx.message.text
    .split(/\s+/)
    .slice(1)
    .join(' ')
    .trim();

  if (!query) {
    return ctx.reply('Usage: /play song name');
  }

  if (!inGroup(ctx)) {
    return ctx.reply('⚠️ /play ko group ke andar use karo.');
  }

  const searching = await ctx.reply(
    '🔎 <b>Best match search ho raha hai...</b>',
    { parse_mode: 'HTML' }
  );

  try {
    const track = await youtubeSearch(query);

    if (!track) {
      return ctx.telegram.editMessageText(
        ctx.chat.id,
        searching.message_id,
        undefined,
        '❌ Koi matching track nahi mila.'
      );
    }

    const result = db.prepare(`
      INSERT INTO queue
      (
        chat_id,
        title,
        artist,
        preview_url,
        duration,
        requested_by,
        status,
        created_at
      )
      VALUES (?, ?, ?, ?, 0, ?, 'queued', ?)
    `).run(
      String(ctx.chat.id),
      track.title,
      track.artist,
      track.url,
      ctx.from.username
        ? `@${ctx.from.username}`
        : (ctx.from.first_name || 'User'),
      Date.now()
    );

    logAction.run(
      'queue_add',
      String(ctx.from.id),
      String(result.lastInsertRowid),
      String(ctx.chat.id),
      track.title,
      Date.now()
    );

    const caption =
      `🎶 <b>NOW REQUESTED</b>\n\n` +
      `🎧 <b>${esc(track.title)}</b>\n` +
      `👤 ${esc(track.artist)}\n` +
      `🙋 ${esc(ctx.from.first_name || 'User')}\n\n` +
      `⚡ Best match queue mein add ho gaya.`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('⏸ Pause', 'player:pause'),
        Markup.button.callback('▶️ Resume', 'player:resume')
      ],
      [
        Markup.button.callback('⏭ Skip', 'player:skip'),
        Markup.button.callback('⏹ Stop', 'player:stop')
      ],
      [
        Markup.button.callback('📜 Queue', 'player:queue')
      ]
    ]);

    await ctx.telegram.deleteMessage(
      ctx.chat.id,
      searching.message_id
    ).catch(() => {});

    if (track.thumbnail) {
      await ctx.replyWithPhoto(track.thumbnail, {
        caption,
        parse_mode: 'HTML',
        ...keyboard
      });
    } else {
      await ctx.reply(caption, {
        parse_mode: 'HTML',
        ...keyboard
      });
    }

  } catch (error) {
    console.error('YouTube search / queue error:', error);

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      searching.message_id,
      undefined,
      `❌ Search failed: ${esc(error.message || 'Unknown error')}`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
  }
});

bot.command('queue', async ctx => {
  if (!inGroup(ctx)) {
    return ctx.reply('Use this command in a group.');
  }

  const rows = db.prepare(`
    SELECT title, artist, requested_by, status
    FROM queue
    WHERE chat_id=?
      AND status IN ('queued','starting','playing')
    ORDER BY created_at ASC, id ASC
    LIMIT 15
  `).all(String(ctx.chat.id));

  if (!rows.length) {
    return ctx.reply('📭 Queue empty hai. /play se song lagao.');
  }

  const text = rows.map((r, i) =>
    `${i + 1}. <b>${esc(r.title)}</b> — ${esc(r.artist)}\n` +
    `${r.status === 'playing' ? '▶️ Playing' : '🕒 Queued'} · ` +
    `${esc(r.requested_by || 'User')}`
  ).join('\n\n');

  return ctx.reply(
    `🎶 <b>MALIK MUSIC QUEUE</b>\n\n${text}`,
    { parse_mode: 'HTML' }
  );
});

for (const action of ['pause', 'resume', 'skip', 'stop']) {
  bot.command(action, async ctx => {
    if (!inGroup(ctx)) {
      return ctx.reply('Use this command in a group.');
    }

    if (!await requireAdmin(ctx)) return;

    addControl(ctx.chat.id, action);

    const messages = {
      pause: '⏸ Pause requested.',
      resume: '▶️ Resume requested.',
      skip: '⏭ Skip requested.',
      stop: '⏹ Playback stopped.'
    };

    await ctx.reply(messages[action]);
  });
}

bot.command('volume', async ctx => {
  if (!inGroup(ctx)) {
    return ctx.reply('Use this command in a group.');
  }

  if (!await requireAdmin(ctx)) return;

  const value = Number(ctx.message.text.split(/\s+/)[1]);

  if (!Number.isInteger(value) || value < 1 || value > 200) {
    return ctx.reply('Usage: /volume 1-200');
  }

  addControl(ctx.chat.id, `volume:${value}`);

  return ctx.reply(`🔊 Volume ${value}% requested.`);
});

bot.command('clearqueue', async ctx => {
  if (!inGroup(ctx)) {
    return ctx.reply('Use this command in a group.');
  }

  if (!await requireAdmin(ctx)) return;

  db.prepare(`
    UPDATE queue
    SET status='cleared'
    WHERE chat_id=? AND status='queued'
  `).run(String(ctx.chat.id));

  return ctx.reply('🗑 Waiting queue cleared.');
});

bot.command('shuffle', async ctx => {
  if (!inGroup(ctx)) {
    return ctx.reply('Use this command in a group.');
  }

  if (!await requireAdmin(ctx)) return;

  addControl(ctx.chat.id, 'shuffle');

  return ctx.reply('🔀 Queue shuffle requested.');
});

bot.action(/^player:(pause|resume|skip|stop|queue)$/, async ctx => {
  const action = ctx.match[1];

  if (action === 'queue') {
    await ctx.answerCbQuery();

    const rows = db.prepare(`
      SELECT title, status
      FROM queue
      WHERE chat_id=?
        AND status IN ('queued','starting','playing')
      ORDER BY created_at, id
      LIMIT 10
    `).all(String(ctx.chat.id));

    return ctx.reply(
      rows.length
        ? rows.map((r, i) => `${i + 1}. ${esc(r.title)} — ${r.status}`).join('\n')
        : 'Queue empty.'
    );
  }

  if (!await requireAdmin(ctx)) {
    return ctx.answerCbQuery('Admins only.', { show_alert: true });
  }

  addControl(ctx.chat.id, action);

  return ctx.answerCbQuery(`${action} requested.`);
});

bot.command('stats', async ctx => {
  if (!isOwner(ctx)) return ctx.reply('⛔ Owner only.');

  const users = db.prepare('SELECT COUNT(*) n FROM users').get().n;
  const groups = db.prepare('SELECT COUNT(*) n FROM groups_list').get().n;

  const queued = db.prepare(`
    SELECT COUNT(*) n FROM queue
    WHERE status IN ('queued','starting','playing')
  `).get().n;

  const banned = db.prepare(
    'SELECT COUNT(*) n FROM banned_users'
  ).get().n;

  return ctx.reply(
    `📊 <b>MALIK MUSIC STATS</b>\n\n` +
    `👤 Users: ${users}\n` +
    `👥 Groups: ${groups}\n` +
    `🎵 Active queue items: ${queued}\n` +
    `🚫 Banned: ${banned}`,
    { parse_mode: 'HTML' }
  );
});

bot.command('ban', async ctx => {
  if (!isOwner(ctx)) return ctx.reply('⛔ Owner only.');

  const id = ctx.message.text.split(/\s+/)[1];

  if (!/^\d+$/.test(id || '')) {
    return ctx.reply('Usage: /ban USER_ID');
  }

  db.prepare(`
    INSERT OR REPLACE INTO banned_users
    (user_id, reason, banned_at)
    VALUES (?, ?, ?)
  `).run(id, 'Owner ban', Date.now());

  logAction.run(
    'ban',
    String(ctx.from.id),
    id,
    String(ctx.chat.id),
    '',
    Date.now()
  );

  return ctx.reply(`🚫 Banned user ${id}.`);
});

bot.command('unban', async ctx => {
  if (!isOwner(ctx)) return ctx.reply('⛔ Owner only.');

  const id = ctx.message.text.split(/\s+/)[1];

  if (!/^\d+$/.test(id || '')) {
    return ctx.reply('Usage: /unban USER_ID');
  }

  db.prepare(
    'DELETE FROM banned_users WHERE user_id=?'
  ).run(id);

  logAction.run(
    'unban',
    String(ctx.from.id),
    id,
    String(ctx.chat.id),
    '',
    Date.now()
  );

  return ctx.reply(`✅ Unbanned user ${id}.`);
});

bot.catch((error, ctx) => {
  console.error('Telegram bot error:', error);

  if (ctx?.chat) {
    ctx.reply('⚠️ Bot error. Please try again.').catch(() => {});
  }
});

bot.launch().then(() => {
  console.log('Malik Music bot started.');
}).catch(error => {
  console.error('Bot startup failed:', error);
  process.exit(1);
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));