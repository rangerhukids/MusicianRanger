require("dotenv").config();

const { Telegraf, Markup } = require("telegraf");
const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// CONFIG
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const TOKEN = process.env.BOT_TOKEN;
const OWNER_ID = String(process.env.OWNER_ID || "");
const API_KEY = process.env.YOUTUBE_API_KEY;
const BOT_USERNAME = "malikdarobot";
const SUPPORT_USERNAME = "sweetissalty";

if (!TOKEN || !API_KEY || !OWNER_ID) {
    console.error("Missing BOT_TOKEN, OWNER_ID or YOUTUBE_API_KEY");
    process.exit(1);
}

const DB_PATH = process.env.DATABASE_PATH || "./data/malik_music.sqlite";

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);

db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 30000");

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// DATABASE TABLES
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

db.exec(`
CREATE TABLE IF NOT EXISTS users (
    user_id TEXT PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    joined_at INTEGER
);

CREATE TABLE IF NOT EXISTS groups_list (
    chat_id TEXT PRIMARY KEY,
    title TEXT,
    added_at INTEGER
);

CREATE TABLE IF NOT EXISTS queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    title TEXT NOT NULL,
    artist TEXT,
    preview_url TEXT NOT NULL,
    duration INTEGER DEFAULT 0,
    requested_by TEXT,
    status TEXT DEFAULT 'queued',
    created_at INTEGER
);

CREATE TABLE IF NOT EXISTS controls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    action TEXT NOT NULL,
    created_at INTEGER,
    processed INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS banned_users (
    user_id TEXT PRIMARY KEY,
    reason TEXT,
    banned_at INTEGER
);
`);

const bot = new Telegraf(TOKEN);
const searches = new Map();

const LINE = "━━━━━━━━━━━━━━━━━━━━";
const NAME = "𝗠𝗔𝗟𝗜𝗞 𝗠𝗨𝗦𝗜𝗖";

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// HELPERS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function escapeHTML(text = "") {
    return String(text).replace(/[&<>"']/g, char => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    })[char]);
}

function isOwner(ctx) {
    return String(ctx.from?.id) === OWNER_ID;
}

function isGroup(ctx) {
    return ["group", "supergroup"].includes(ctx.chat?.type);
}

async function isAdmin(ctx) {
    if (!isGroup(ctx)) return false;
    if (isOwner(ctx)) return true;

    try {
        const member = await ctx.telegram.getChatMember(
            ctx.chat.id,
            ctx.from.id
        );

        return ["creator", "administrator"].includes(member.status);
    } catch {
        return false;
    }
}

function addControl(chatId, action) {
    db.prepare(`
        INSERT INTO controls (chat_id, action, created_at)
        VALUES (?, ?, ?)
    `).run(String(chatId), action, Date.now());
}

function homeKeyboard() {
    return Markup.inlineKeyboard([
        [
            Markup.button.callback("🎧 Music Commands", "help"),
            Markup.button.callback("📊 Statistics", "stats")
        ],
        [
            Markup.button.url(
                "➕ Add to Group",
                `https://t.me/${BOT_USERNAME}?startgroup=true`
            )
        ],
        [
            Markup.button.url(
                "💬 Support",
                `https://t.me/${SUPPORT_USERNAME}`
            )
        ]
    ]);
}

function playerKeyboard(chatId) {
    return Markup.inlineKeyboard([
        [
            Markup.button.callback("⏸ Pause", `ctl:${chatId}:pause`),
            Markup.button.callback("▶️ Resume", `ctl:${chatId}:resume`)
        ],
        [
            Markup.button.callback("⏭ Skip", `ctl:${chatId}:skip`),
            Markup.button.callback("⏹ Stop", `ctl:${chatId}:stop`)
        ],
        [
            Markup.button.callback("📜 Queue", `queue:${chatId}`)
        ]
    ]);
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// USER & GROUP TRACKING
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

bot.use(async (ctx, next) => {
    if (ctx.from) {
        db.prepare(`
            INSERT INTO users (user_id, username, first_name, joined_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET
                username=excluded.username,
                first_name=excluded.first_name
        `).run(
            String(ctx.from.id),
            ctx.from.username || "",
            ctx.from.first_name || "",
            Date.now()
        );

        const banned = db.prepare(
            "SELECT user_id FROM banned_users WHERE user_id=?"
        ).get(String(ctx.from.id));

        if (banned && !isOwner(ctx)) {
            if (ctx.callbackQuery) {
                return ctx.answerCbQuery(
                    "Your access is restricted.",
                    { show_alert: true }
                );
            }
            return;
        }
    }

    if (isGroup(ctx)) {
        db.prepare(`
            INSERT INTO groups_list (chat_id, title, added_at)
            VALUES (?, ?, ?)
            ON CONFLICT(chat_id) DO UPDATE SET
                title=excluded.title
        `).run(
            String(ctx.chat.id),
            ctx.chat.title || "Group",
            Date.now()
        );
    }

    return next();
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// YOUTUBE SEARCH
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function youtubeSearch(query) {
    const url = new URL(
        "https://www.googleapis.com/youtube/v3/search"
    );

    url.search = new URLSearchParams({
        part: "snippet",
        q: query,
        type: "video",
        videoCategoryId: "10",
        maxResults: "8",
        key: API_KEY
    }).toString();

    const response = await fetch(url, {
        signal: AbortSignal.timeout(15000)
    });

    const data = await response.json();

    if (!response.ok) {
        throw new Error(
            data.error?.message || "YouTube API error"
        );
    }

    return (data.items || []).map(item => ({
        id: item.id.videoId,
        title: item.snippet.title,
        channel: item.snippet.channelTitle,
        thumbnail:
            item.snippet.thumbnails?.high?.url ||
            item.snippet.thumbnails?.medium?.url,
        url: `https://www.youtube.com/watch?v=${item.id.videoId}`
    }));
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// START
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

bot.start(async ctx => {
    const name = escapeHTML(ctx.from.first_name || "Music Lover");

    const caption =
        `✦ <b>WELCOME TO ${NAME}</b>\n` +
        `${LINE}\n\n` +
        `Hey ${name}! 👋\n\n` +
        `Your premium group music experience starts here.\n\n` +
        `🎵 YouTube Music Search\n` +
        `🎧 Voice Chat Playback\n` +
        `📜 Smart Music Queue\n` +
        `⚡ Fast Player Controls\n` +
        `💎 Premium Interface\n\n` +
        `${LINE}\n` +
        `<i>Powered by Malik Music</i>`;

    await ctx.reply(caption, {
        parse_mode: "HTML",
        ...homeKeyboard()
    });
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// HELP
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const HELP =
    `🎧 <b>${NAME} — COMMAND CENTER</b>\n` +
    `${LINE}\n\n` +
    `<b>🎵 MUSIC COMMANDS</b>\n` +
    `/play song name — Search & play\n` +
    `/queue — View queue\n` +
    `/pause — Pause music\n` +
    `/resume — Resume music\n` +
    `/skip — Skip current song\n` +
    `/stop — Stop playback\n` +
    `/volume 1-200 — Change volume\n` +
    `/shuffle — Shuffle queue\n` +
    `/clearqueue — Clear queue\n\n` +
    `<b>⚙️ GENERAL</b>\n` +
    `/start — Home screen\n` +
    `/help — Commands\n\n` +
    `${LINE}\n` +
    `💬 Support: @${SUPPORT_USERNAME}`;

bot.help(ctx => ctx.reply(HELP, {
    parse_mode: "HTML",
    ...Markup.inlineKeyboard([
        [Markup.button.callback("🏠 Home", "home")]
    ])
}));

bot.action("help", async ctx => {
    await ctx.answerCbQuery();

    await ctx.editMessageText(HELP, {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([
            [Markup.button.callback("🏠 Home", "home")]
        ])
    }).catch(() => {});
});

bot.action("home", async ctx => {
    await ctx.answerCbQuery();

    await ctx.editMessageText(
        `✦ <b>${NAME}</b>\n\nPremium music for your Telegram groups.`,
        {
            parse_mode: "HTML",
            ...homeKeyboard()
        }
    ).catch(() => {});
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// PLAY COMMAND
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

bot.command("play", async ctx => {
    if (!isGroup(ctx)) {
        return ctx.reply(
            "🎧 Add me to a group to play music."
        );
    }

    const query = ctx.message.text
        .split(/\s+/)
        .slice(1)
        .join(" ")
        .trim();

    if (!query) {
        return ctx.reply(
            "🔎 <b>What do you want to listen to?</b>\n\n" +
            "Example: <code>/play faded alan walker</code>",
            { parse_mode: "HTML" }
        );
    }

    const msg = await ctx.reply(
        `🔎 <b>SEARCHING YOUTUBE</b>\n\n${escapeHTML(query)}\n\n<i>Please wait...</i>`,
        { parse_mode: "HTML" }
    );

    try {
        const results = await youtubeSearch(query);

        if (!results.length) {
            return ctx.telegram.editMessageText(
                ctx.chat.id,
                msg.message_id,
                undefined,
                "❌ No matching songs found."
            );
        }

        const key = `${ctx.chat.id}:${ctx.from.id}`;

        searches.set(key, {
            tracks: results,
            createdAt: Date.now()
        });

        const buttons = results.map((track, index) => [
            Markup.button.callback(
                `${index + 1}. ${track.title}`.slice(0, 55),
                `pick:${ctx.chat.id}:${ctx.from.id}:${index}`
            )
        ]);

        await ctx.telegram.editMessageText(
            ctx.chat.id,
            msg.message_id,
            undefined,
            `🎵 <b>YOUTUBE SEARCH RESULTS</b>\n` +
            `${LINE}\n\n` +
            results.map((track, index) =>
                `<b>${index + 1}.</b> ${escapeHTML(track.title)}\n` +
                `👤 ${escapeHTML(track.channel)}`
            ).join("\n\n") +
            `\n\n${LINE}\n<i>Select your track below.</i>`,
            {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard(buttons)
            }
        );

    } catch (error) {
        console.error("Search error:", error);

        await ctx.telegram.editMessageText(
            ctx.chat.id,
            msg.message_id,
            undefined,
            `❌ Search failed: ${escapeHTML(error.message)}`,
            { parse_mode: "HTML" }
        ).catch(() => {});
    }
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// TRACK SELECTION
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

bot.action(
    /^pick:(-?\d+):(\d+):(\d+)$/,
    async ctx => {
        const chatId = ctx.match[1];
        const userId = ctx.match[2];
        const index = Number(ctx.match[3]);

        if (
            String(ctx.from.id) !== userId ||
            String(ctx.chat.id) !== chatId
        ) {
            return ctx.answerCbQuery(
                "This search belongs to another user.",
                { show_alert: true }
            );
        }

        const key = `${chatId}:${userId}`;
        const data = searches.get(key);

        if (
            !data ||
            Date.now() - data.createdAt > 300000 ||
            !data.tracks[index]
        ) {
            searches.delete(key);

            return ctx.answerCbQuery(
                "Search expired. Run /play again.",
                { show_alert: true }
            );
        }

        const track = data.tracks[index];

        db.prepare(`
            INSERT INTO queue
            (chat_id, title, artist, preview_url, duration,
             requested_by, status, created_at)
            VALUES (?, ?, ?, ?, 0, ?, 'queued', ?)
        `).run(
            chatId,
            track.title,
            track.channel,
            track.url,
            ctx.from.username
                ? `@${ctx.from.username}`
                : ctx.from.first_name,
            Date.now()
        );

        searches.delete(key);

        await ctx.answerCbQuery("Added to music queue!");

        const caption =
            `✦ <b>ADDED TO PLAYLIST</b>\n` +
            `${LINE}\n\n` +
            `🎵 <b>${escapeHTML(track.title)}</b>\n` +
            `👤 ${escapeHTML(track.channel)}\n\n` +
            `🙋 Requested by: ${escapeHTML(ctx.from.first_name)}\n\n` +
            `<i>Music added to the group queue.</i>`;

        const keyboard = Markup.inlineKeyboard([
            [
                Markup.button.url("▶️ YouTube", track.url),
                Markup.button.callback("📜 Queue", `queue:${chatId}`)
            ]
        ]);

        if (track.thumbnail) {
            await ctx.replyWithPhoto(track.thumbnail, {
                caption,
                parse_mode: "HTML",
                ...keyboard
            }).catch(() => ctx.reply(caption, {
                parse_mode: "HTML",
                ...keyboard
            }));
        } else {
            await ctx.reply(caption, {
                parse_mode: "HTML",
                ...keyboard
            });
        }
    }
);

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// QUEUE
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function getQueue(chatId) {
    return db.prepare(`
        SELECT title, artist, status
        FROM queue
        WHERE chat_id=?
        AND status IN ('queued', 'playing')
        ORDER BY created_at ASC, id ASC
        LIMIT 15
    `).all(String(chatId));
}

async function sendQueue(ctx, chatId) {
    const tracks = getQueue(chatId);

    const body = tracks.length
        ? tracks.map((track, i) =>
            `<b>${i + 1}.</b> ${escapeHTML(track.title)}\n` +
            `👤 ${escapeHTML(track.artist || "Unknown")}\n` +
            `${track.status === "playing" ? "▶️ Playing" : "🕒 Queued"}`
        ).join("\n\n")
        : "📭 The music queue is empty.";

    return ctx.reply(
        `📜 <b>GROUP PLAYLIST</b>\n${LINE}\n\n${body}`,
        { parse_mode: "HTML" }
    );
}

bot.command("queue", ctx => sendQueue(ctx, ctx.chat.id));

bot.action(/^queue:(-?\d+)$/, async ctx => {
    if (String(ctx.chat.id) !== ctx.match[1]) {
        return ctx.answerCbQuery("Invalid group.");
    }

    await ctx.answerCbQuery();

    const tracks = getQueue(ctx.match[1]);

    const body = tracks.length
        ? tracks.map((track, i) =>
            `${i + 1}. ${escapeHTML(track.title)}`
        ).join("\n")
        : "📭 Queue is empty.";

    await ctx.reply(
        `📜 <b>GROUP QUEUE</b>\n\n${body}`,
        { parse_mode: "HTML" }
    );
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// PLAYER COMMANDS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const commands = [
    ["pause", "pause"],
    ["resume", "resume"],
    ["skip", "skip"],
    ["stop", "stop"],
    ["shuffle", "shuffle"],
    ["clearqueue", "clearqueue"]
];

for (const [command, action] of commands) {
    bot.command(command, async ctx => {
        if (!isGroup(ctx)) {
            return ctx.reply("Use this command in a group.");
        }

        if (!await isAdmin(ctx)) {
            return ctx.reply("⛔ Group administrators only.");
        }

        if (action === "clearqueue") {
            db.prepare(`
                UPDATE queue SET status='cancelled'
                WHERE chat_id=? AND status='queued'
            `).run(String(ctx.chat.id));
        }

        addControl(ctx.chat.id, action);

        await ctx.reply(
            `✦ <b>${NAME}</b>\n\n` +
            `✅ ${action.toUpperCase()} command sent to assistant.`,
            { parse_mode: "HTML" }
        );
    });
}

bot.command("volume", async ctx => {
    if (!isGroup(ctx)) return;
    if (!await isAdmin(ctx)) {
        return ctx.reply("⛔ Group administrators only.");
    }

    const value = Number(ctx.message.text.split(/\s+/)[1]);

    if (!Number.isInteger(value) || value < 1 || value > 200) {
        return ctx.reply("Usage: /volume 1-200");
    }

    addControl(ctx.chat.id, `volume:${value}`);

    await ctx.reply(`🔊 Volume request: ${value}%`);
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// INLINE PLAYER CONTROLS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

bot.action(
    /^ctl:(-?\d+):(pause|resume|skip|stop)$/,
    async ctx => {
        if (String(ctx.chat.id) !== ctx.match[1]) {
            return ctx.answerCbQuery("Invalid group.");
        }

        if (!await isAdmin(ctx)) {
            return ctx.answerCbQuery(
                "Group administrators only.",
                { show_alert: true }
            );
        }

        addControl(ctx.match[1], ctx.match[2]);

        await ctx.answerCbQuery(
            `${ctx.match[2].toUpperCase()} requested.`
        );
    }
);

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// STATISTICS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function sendStats(ctx) {
    const users = db.prepare(
        "SELECT COUNT(*) AS total FROM users"
    ).get().total;

    const groups = db.prepare(
        "SELECT COUNT(*) AS total FROM groups_list"
    ).get().total;

    const songs = db.prepare(
        "SELECT COUNT(*) AS total FROM queue"
    ).get().total;

    const caption =
        `📊 <b>${NAME} — STATISTICS</b>\n` +
        `${LINE}\n\n` +
        `👤 Users: <b>${users}</b>\n` +
        `👥 Groups: <b>${groups}</b>\n` +
        `🎵 Songs requested: <b>${songs}</b>\n\n` +
        `${LINE}`;

    return ctx.reply(caption, {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([
            [Markup.button.callback("🏠 Home", "home")]
        ])
    });
}

bot.command("stats", async ctx => {
    if (!isOwner(ctx)) {
        return ctx.reply("⛔ Owner only.");
    }

    return sendStats(ctx);
});

bot.action("stats", async ctx => {
    await ctx.answerCbQuery();

    const users = db.prepare(
        "SELECT COUNT(*) AS total FROM users"
    ).get().total;

    const groups = db.prepare(
        "SELECT COUNT(*) AS total FROM groups_list"
    ).get().total;

    const songs = db.prepare(
        "SELECT COUNT(*) AS total FROM queue"
    ).get().total;

    await ctx.reply(
        `📊 <b>${NAME} STATISTICS</b>\n\n` +
        `👤 Users: ${users}\n` +
        `👥 Groups: ${groups}\n` +
        `🎵 Songs: ${songs}`,
        { parse_mode: "HTML" }
    );
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// OWNER PANEL
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

bot.command("admin", async ctx => {
    if (!isOwner(ctx)) {
        return ctx.reply("⛔ Owner access required.");
    }

    await ctx.reply(
        `⚙️ <b>MALIK MUSIC OWNER PANEL</b>\n` +
        `${LINE}\n\n` +
        `/stats — Statistics\n` +
        `/broadcast MESSAGE — Broadcast\n` +
        `/ban USER_ID — Ban user\n` +
        `/unban USER_ID — Unban user`,
        { parse_mode: "HTML" }
    );
});

bot.command("ban", async ctx => {
    if (!isOwner(ctx)) return ctx.reply("⛔ Owner only.");

    const id = ctx.message.text.split(/\s+/)[1];

    if (!/^\d+$/.test(id || "")) {
        return ctx.reply("Usage: /ban USER_ID");
    }

    db.prepare(`
        INSERT OR REPLACE INTO banned_users
        (user_id, reason, banned_at)
        VALUES (?, ?, ?)
    `).run(id, "Owner restriction", Date.now());

    await ctx.reply(`🚫 User ${id} banned.`);
});

bot.command("unban", async ctx => {
    if (!isOwner(ctx)) return ctx.reply("⛔ Owner only.");

    const id = ctx.message.text.split(/\s+/)[1];

    if (!/^\d+$/.test(id || "")) {
        return ctx.reply("Usage: /unban USER_ID");
    }

    db.prepare(
        "DELETE FROM banned_users WHERE user_id=?"
    ).run(id);

    await ctx.reply(`✅ User ${id} unbanned.`);
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// BROADCAST
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

bot.command("broadcast", async ctx => {
    if (!isOwner(ctx)) return ctx.reply("⛔ Owner only.");

    const message = ctx.message.text
        .split(/\s+/)
        .slice(1)
        .join(" ")
        .trim();

    if (!message) {
        return ctx.reply("Usage: /broadcast Your announcement");
    }

    const users = db.prepare(
        "SELECT user_id FROM users"
    ).all();

    await ctx.reply("📡 Broadcast started...");

    let sent = 0;
    let failed = 0;

    for (const user of users) {
        try {
            await ctx.telegram.sendMessage(
                user.user_id,
                `📢 <b>ANNOUNCEMENT</b>\n\n${escapeHTML(message)}`,
                { parse_mode: "HTML" }
            );
            sent++;
        } catch {
            failed++;
        }

        await new Promise(resolve => setTimeout(resolve, 50));
    }

    await ctx.reply(
        `✅ <b>BROADCAST COMPLETE</b>\n\n` +
        `Delivered: ${sent}\nFailed: ${failed}`,
        { parse_mode: "HTML" }
    );
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ERROR HANDLING
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

bot.catch((error, ctx) => {
    console.error("Bot error:", error);

    if (ctx?.chat) {
        ctx.reply("⚠️ Something went wrong.").catch(() => {});
    }
});

bot.launch()
    .then(() => console.log("✦ MALIK MUSIC BOT ONLINE"))
    .catch(error => {
        console.error("Bot startup error:", error);
        process.exit(1);
    });

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));