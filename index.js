'use strict';

require('dotenv').config();

const { Telegraf, Markup } = require('telegraf');
const db = require('./database');

const BOT_TOKEN = process.env.BOT_TOKEN;
const OWNER_ID = String(process.env.OWNER_ID || '');
const BOT_USERNAME = process.env.BOT_USERNAME || '';
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;

if (!BOT_TOKEN) {
    console.error('BOT_TOKEN missing!');
    process.exit(1);
}

if (!YOUTUBE_API_KEY) {
    console.error('YOUTUBE_API_KEY missing!');
    process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);
const searches = new Map();

function isOwner(ctx) {
    return String(ctx.from?.id) === OWNER_ID;
}

function escapeHTML(value = '') {
    return String(value).replace(/[&<>"']/g, char => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[char]));
}

function isGroup(ctx) {
    return ['group', 'supergroup'].includes(ctx.chat?.type);
}

async function isAdmin(ctx) {
    if (!isGroup(ctx)) return false;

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
    if (isOwner(ctx) || await isAdmin(ctx)) return true;

    await ctx.reply('⛔ Group administrators only.');
    return false;
}

/* DATABASE TRACKING */

bot.use(async (ctx, next) => {
    if (ctx.from) {
        db.prepare(`
            INSERT INTO users
            (user_id, username, first_name, joined_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET
            username=excluded.username,
            first_name=excluded.first_name
        `).run(
            String(ctx.from.id),
            ctx.from.username || '',
            ctx.from.first_name || '',
            Date.now()
        );
    }

    if (isGroup(ctx)) {
        db.prepare(`
            INSERT INTO groups_list
            (chat_id, title, added_at)
            VALUES (?, ?, ?)
            ON CONFLICT(chat_id) DO UPDATE SET
            title=excluded.title
        `).run(
            String(ctx.chat.id),
            ctx.chat.title || 'Group',
            Date.now()
        );
    }

    return next();
});

/* YOUTUBE SEARCH */

async function youtubeSearch(query) {
    const params = new URLSearchParams({
        part: 'snippet',
        type: 'video',
        maxResults: '10',
        q: query,
        videoCategoryId: '10',
        key: YOUTUBE_API_KEY
    });

    const response = await fetch(
        `https://www.googleapis.com/youtube/v3/search?${params}`
    );

    if (!response.ok) {
        const error = await response.text();
        throw new Error(error);
    }

    const data = await response.json();

    return (data.items || []).map(item => ({
        id: item.id.videoId,
        title: item.snippet.title,
        channel: item.snippet.channelTitle,
        thumbnail: item.snippet.thumbnails.high?.url,
        url: `https://www.youtube.com/watch?v=${item.id.videoId}`
    }));
}

/* START */

bot.start(async ctx => {
    const buttons = [];

    if (BOT_USERNAME) {
        buttons.push([
            Markup.button.url(
                '➕ Add to Group',
                `https://t.me/${BOT_USERNAME}?startgroup=true`
            )
        ]);
    }

    await ctx.reply(
        '🎵 <b>WELCOME TO MALIK MUSIC</b>\n\n' +
        'Search music using YouTube.\n\n' +
        'Use /play SONG NAME to search.\n' +
        'Use /help for commands.',
        {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard(buttons)
        }
    );
});

/* HELP */

bot.help(async ctx => {
    await ctx.reply(
        '<b>🎧 MALIK MUSIC COMMANDS</b>\n\n' +
        '<b>Users</b>\n' +
        '/start - Start bot\n' +
        '/help - Help\n' +
        '/play - Search music\n' +
        '/queue - View queue\n\n' +
        '<b>Group Admins</b>\n' +
        '/pause - Pause playback\n' +
        '/resume - Resume playback\n' +
        '/skip - Skip track\n' +
        '/stop - Stop playback\n' +
        '/volume - Change volume\n' +
        '/shuffle - Shuffle queue\n' +
        '/clearqueue - Clear queue\n\n' +
        '<b>Owner</b>\n' +
        '/stats - Bot statistics\n' +
        '/ban - Ban user\n' +
        '/unban - Unban user',
        { parse_mode: 'HTML' }
    );
});

/* PLAY / SEARCH */

bot.command('play', async ctx => {
    if (!isGroup(ctx)) {
        return ctx.reply('Use /play inside your group.');
    }

    const query = ctx.message.text
        .split(/\s+/)
        .slice(1)
        .join(' ')
        .trim();

    if (!query) {
        return ctx.reply('Usage: /play song name');
    }

    await ctx.reply('🔎 Searching YouTube...');

    try {
        const results = await youtubeSearch(query);

        if (!results.length) {
            return ctx.reply('❌ No results found.');
        }

        const key = `${ctx.chat.id}:${ctx.from.id}`;
        searches.set(key, results);

        const buttons = results.map((track, index) => [
            Markup.button.callback(
                `${index + 1}. ${track.title}`.slice(0, 60),
                `yt:${ctx.chat.id}:${ctx.from.id}:${index}`
            )
        ]);

        await ctx.reply(
            '🎵 <b>YOUTUBE SEARCH RESULTS</b>\n\n' +
            results.map((track, index) =>
                `${index + 1}. <b>${escapeHTML(track.title)}</b>\n` +
                `📺 ${escapeHTML(track.channel)}`
            ).join('\n\n'),
            {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard(buttons)
            }
        );

    } catch (error) {
        console.error('YouTube search:', error.message);
        await ctx.reply('❌ YouTube search failed.');
    }
});

/* SELECT RESULT */

bot.action(/^yt:(-?\d+):(\d+):(\d+)$/, async ctx => {
    const chatId = ctx.match[1];
    const userId = ctx.match[2];
    const index = Number(ctx.match[3]);

    if (
        String(ctx.chat.id) !== chatId ||
        String(ctx.from.id) !== userId
    ) {
        return ctx.answerCbQuery(
            'This search belongs to another user.',
            { show_alert: true }
        );
    }

    const key = `${chatId}:${userId}`;
    const results = searches.get(key);

    if (!results || !results[index]) {
        return ctx.answerCbQuery(
            'Search expired. Search again.',
            { show_alert: true }
        );
    }

    const track = results[index];

    await ctx.answerCbQuery('YouTube result selected.');

    await ctx.reply(
        '🎵 <b>SELECTED TRACK</b>\n\n' +
        `🎧 ${escapeHTML(track.title)}\n` +
        `📺 ${escapeHTML(track.channel)}\n\n` +
        `▶️ <a href="${track.url}">Open on YouTube</a>\n\n` +
        'VC playback requires a separately configured authorized full-length audio source.',
        {
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: false }
        }
    );
});

/* QUEUE */

bot.command('queue', async ctx => {
    const rows = db.prepare(`
        SELECT title, artist, requested_by, status
        FROM queue
        WHERE chat_id=?
        AND status IN ('queued', 'playing')
        ORDER BY id ASC
        LIMIT 20
    `).all(String(ctx.chat.id));

    if (!rows.length) {
        return ctx.reply('📭 Queue is empty.');
    }

    await ctx.reply(
        '🎶 <b>MALIK MUSIC QUEUE</b>\n\n' +
        rows.map((row, index) =>
            `${index + 1}. ${escapeHTML(row.title)}\n` +
            `${row.status === 'playing' ? '▶️ Playing' : '🕒 Queued'}`
        ).join('\n\n'),
        { parse_mode: 'HTML' }
    );
});

/* ADMIN CONTROLS */

const controlCommands = [
    'pause',
    'resume',
    'skip',
    'stop',
    'clearqueue',
    'shuffle'
];

for (const action of controlCommands) {
    bot.command(action, async ctx => {
        if (!isGroup(ctx)) return;
        if (!await requireAdmin(ctx)) return;

        db.prepare(`
            INSERT INTO controls
            (chat_id, action, created_at, processed)
            VALUES (?, ?, ?, 0)
        `).run(
            String(ctx.chat.id),
            action,
            Date.now()
        );

        if (action === 'clearqueue') {
            db.prepare(`
                DELETE FROM queue
                WHERE chat_id=? AND status='queued'
            `).run(String(ctx.chat.id));
        }

        await ctx.reply(`✅ ${action} request submitted.`);
    });
}

/* VOLUME */

bot.command('volume', async ctx => {
    if (!isGroup(ctx)) return;
    if (!await requireAdmin(ctx)) return;

    const volume = Number(
        ctx.message.text.split(/\s+/)[1]
    );

    if (!Number.isInteger(volume) || volume < 1 || volume > 200) {
        return ctx.reply('Usage: /volume 1-200');
    }

    db.prepare(`
        INSERT INTO controls
        (chat_id, action, created_at, processed)
        VALUES (?, ?, ?, 0)
    `).run(
        String(ctx.chat.id),
        `volume:${volume}`,
        Date.now()
    );

    await ctx.reply(`🔊 Volume request: ${volume}%`);
});

/* OWNER STATS */

bot.command('stats', async ctx => {
    if (!isOwner(ctx)) return ctx.reply('Owner only.');

    const users = db.prepare(
        'SELECT COUNT(*) n FROM users'
    ).get().n;

    const groups = db.prepare(
        'SELECT COUNT(*) n FROM groups_list'
    ).get().n;

    await ctx.reply(
        `📊 MALIK MUSIC STATS\n\nUsers: ${users}\nGroups: ${groups}`
    );
});

/* OWNER BAN */

bot.command('ban', async ctx => {
    if (!isOwner(ctx)) return ctx.reply('Owner only.');

    const id = ctx.message.text.split(/\s+/)[1];

    if (!/^\d+$/.test(id || '')) {
        return ctx.reply('Usage: /ban USER_ID');
    }

    db.prepare(`
        INSERT OR REPLACE INTO banned_users
        (user_id, reason, banned_at)
        VALUES (?, ?, ?)
    `).run(id, 'Owner ban', Date.now());

    await ctx.reply(`🚫 Banned ${id}`);
});

bot.command('unban', async ctx => {
    if (!isOwner(ctx)) return ctx.reply('Owner only.');

    const id = ctx.message.text.split(/\s+/)[1];

    if (!/^\d+$/.test(id || '')) {
        return ctx.reply('Usage: /unban USER_ID');
    }

    db.prepare(
        'DELETE FROM banned_users WHERE user_id=?'
    ).run(id);

    await ctx.reply(`✅ Unbanned ${id}`);
});

/* ERROR HANDLING */

bot.catch((error, ctx) => {
    console.error(error);

    if (ctx?.chat) {
        ctx.reply('⚠️ An error occurred.').catch(() => {});
    }
});

/* LAUNCH */

bot.launch()
    .then(() => console.log('Malik Music started.'))
    .catch(error => {
        console.error(error);
        process.exit(1);
    });

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
