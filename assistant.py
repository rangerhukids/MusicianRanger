import os
import time
import asyncio
import sqlite3
import logging
from pathlib import Path

import yt_dlp

from telethon import TelegramClient
from telethon.sessions import StringSession

from pytgcalls import PyTgCalls, filters
from pytgcalls.types import StreamEnded


# =====================================================
# CONFIG
# =====================================================

API_ID = int(os.getenv("API_ID", "0"))
API_HASH = os.getenv("API_HASH", "")
SESSION = os.getenv("ASSISTANT_SESSION", "")

DB_PATH = os.getenv(
    "DATABASE_PATH",
    "/app/data/malik_music.sqlite"
)

POLL_INTERVAL = 1

Path(DB_PATH).parent.mkdir(
    parents=True,
    exist_ok=True
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(message)s"
)

log = logging.getLogger("MalikMusic")


if not API_ID or not API_HASH or not SESSION:
    raise RuntimeError(
        "API_ID, API_HASH or ASSISTANT_SESSION missing"
    )


# =====================================================
# CLIENTS
# =====================================================

client = TelegramClient(
    StringSession(SESSION),
    API_ID,
    API_HASH
)

calls = PyTgCalls(client)

active_tracks = {}
starting_chats = set()
stopping = False


# =====================================================
# DATABASE
# =====================================================

def connect_db():

    conn = sqlite3.connect(
        DB_PATH,
        timeout=30
    )

    conn.row_factory = sqlite3.Row

    conn.execute(
        "PRAGMA busy_timeout=30000"
    )

    return conn


def execute(query, params=()):

    with connect_db() as conn:

        cursor = conn.execute(
            query,
            params
        )

        conn.commit()

        return cursor.rowcount


def fetchall(query, params=()):

    with connect_db() as conn:

        return conn.execute(
            query,
            params
        ).fetchall()


def initialize_db():

    with connect_db() as conn:

        conn.execute("""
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
            )
        """)

        conn.execute("""
            CREATE TABLE IF NOT EXISTS controls (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id TEXT NOT NULL,
                action TEXT NOT NULL,
                created_at INTEGER,
                processed INTEGER DEFAULT 0
            )
        """)

        conn.commit()


def update_track(queue_id, status, duration=None):

    if duration is None:

        execute(
            """
            UPDATE queue
            SET status=?
            WHERE id=?
            """,
            (status, queue_id)
        )

    else:

        execute(
            """
            UPDATE queue
            SET status=?, duration=?
            WHERE id=?
            """,
            (status, duration, queue_id)
        )


def claim_track(chat_id):

    with connect_db() as conn:

        conn.execute("BEGIN IMMEDIATE")

        row = conn.execute(
            """
            SELECT *
            FROM queue
            WHERE chat_id=?
            AND status='queued'
            ORDER BY created_at ASC, id ASC
            LIMIT 1
            """,
            (str(chat_id),)
        ).fetchone()

        if not row:

            conn.commit()
            return None

        result = conn.execute(
            """
            UPDATE queue
            SET status='starting'
            WHERE id=? AND status='queued'
            """,
            (row["id"],)
        )

        if result.rowcount != 1:

            conn.rollback()
            return None

        conn.commit()

        return dict(row)


# =====================================================
# YOUTUBE RESOLVER
# =====================================================

def resolve_audio(url):

    options = {
        "format": "bestaudio/best",
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "socket_timeout": 25,
        "retries": 3,
        "fragment_retries": 3,
        "extractor_retries": 3,
    }

    with yt_dlp.YoutubeDL(options) as ydl:

        info = ydl.extract_info(
            url,
            download=False
        )

        if not info:
            raise RuntimeError(
                "YouTube returned no audio information"
            )

        stream_url = info.get("url")

        if not stream_url:

            formats = (
                info.get("requested_formats")
                or info.get("formats")
                or []
            )

            audio = next(
                (
                    f for f in reversed(formats)
                    if f.get("url")
                    and f.get("acodec") != "none"
                ),
                None
            )

            if audio:
                stream_url = audio["url"]

        if not stream_url:
            raise RuntimeError(
                "Audio stream URL not found"
            )

        return (
            stream_url,
            int(info.get("duration") or 0)
        )


# =====================================================
# PLAY TRACK
# =====================================================

async def play_track(chat_id):

    chat_id = str(chat_id)

    if chat_id in active_tracks:
        return True

    if chat_id in starting_chats:
        return False

    starting_chats.add(chat_id)

    track = None

    try:

        track = claim_track(chat_id)

        if not track:
            return False

        log.info(
            "Resolving: %s",
            track["title"]
        )

        stream_url, duration = await asyncio.to_thread(
            resolve_audio,
            track["preview_url"]
        )

        log.info(
            "Joining active voice chat: %s",
            chat_id
        )

        # PyTgCalls play() connects to the existing
        # group call and starts the supplied audio stream.
        await calls.play(
            int(chat_id),
            stream_url
        )

        active_tracks[chat_id] = {
            "queue_id": track["id"],
            "title": track["title"],
            "duration": duration,
            "started": time.monotonic()
        }

        update_track(
            track["id"],
            "playing",
            duration
        )

        log.info(
            "NOW PLAYING | %s | %s",
            chat_id,
            track["title"]
        )

        return True

    except Exception as error:

        log.exception(
            "PLAYBACK ERROR | chat=%s",
            chat_id
        )

        if track:
            update_track(
                track["id"],
                "failed"
            )

        return False

    finally:

        starting_chats.discard(chat_id)


# =====================================================
# NEXT TRACK
# =====================================================

async def play_next(chat_id):

    chat_id = str(chat_id)

    for attempt in range(10):

        if chat_id in active_tracks:
            return

        rows = fetchall(
            """
            SELECT id
            FROM queue
            WHERE chat_id=?
            AND status='queued'
            LIMIT 1
            """,
            (chat_id,)
        )

        if not rows:
            return

        result = await play_track(chat_id)

        if result:
            return

    log.warning(
        "Could not start next track in %s",
        chat_id
    )


# =====================================================
# STOP TRACK
# =====================================================

async def stop_track(chat_id, status="stopped"):

    chat_id = str(chat_id)

    track = active_tracks.pop(
        chat_id,
        None
    )

    try:

        await calls.leave_call(
            int(chat_id)
        )

    except Exception:

        log.warning(
            "Voice chat leave failed for %s",
            chat_id,
            exc_info=True
        )

    if track:

        update_track(
            track["queue_id"],
            status
        )


# =====================================================
# STREAM END EVENT
# =====================================================

@calls.on_update(filters.stream_end())
async def stream_end_handler(_, update: StreamEnded):

    chat_id = str(update.chat_id)

    log.info(
        "Stream finished in %s",
        chat_id
    )

    track = active_tracks.pop(
        chat_id,
        None
    )

    if track:

        update_track(
            track["queue_id"],
            "finished"
        )

    await play_next(chat_id)


# =====================================================
# CONTROLS
# =====================================================

async def process_controls():

    rows = fetchall(
        """
        SELECT *
        FROM controls
        WHERE processed=0
        ORDER BY id ASC
        LIMIT 30
        """
    )

    for row in rows:

        control_id = row["id"]
        chat_id = str(row["chat_id"])
        action = row["action"]

        try:

            if action == "pause":

                await calls.pause(
                    int(chat_id)
                )

            elif action == "resume":

                await calls.resume(
                    int(chat_id)
                )

            elif action == "skip":

                await stop_track(
                    chat_id,
                    "skipped"
                )

                await play_next(chat_id)

            elif action == "stop":

                await stop_track(
                    chat_id,
                    "stopped"
                )

                execute(
                    """
                    UPDATE queue
                    SET status='stopped'
                    WHERE chat_id=?
                    AND status='queued'
                    """,
                    (chat_id,)
                )

            elif action.startswith("volume:"):

                volume = int(
                    action.split(":", 1)[1]
                )

                if not 1 <= volume <= 200:
                    raise ValueError("Invalid volume")

                await calls.change_volume_call(
                    int(chat_id),
                    volume
                )

            elif action == "shuffle":

                with connect_db() as conn:

                    tracks = conn.execute(
                        """
                        SELECT id
                        FROM queue
                        WHERE chat_id=?
                        AND status='queued'
                        ORDER BY RANDOM()
                        """,
                        (chat_id,)
                    ).fetchall()

                    now = int(time.time() * 1000)

                    for index, item in enumerate(tracks):

                        conn.execute(
                            """
                            UPDATE queue
                            SET created_at=?
                            WHERE id=?
                            """,
                            (now + index, item["id"])
                        )

                    conn.commit()

            else:

                log.warning(
                    "Unknown action: %s",
                    action
                )

        except Exception:

            log.exception(
                "CONTROL ERROR | %s",
                action
            )

        finally:

            execute(
                """
                UPDATE controls
                SET processed=1
                WHERE id=?
                """,
                (control_id,)
            )


# =====================================================
# QUEUE WATCHER
# =====================================================

async def queue_worker():

    while not stopping:

        try:

            rows = fetchall(
                """
                SELECT DISTINCT chat_id
                FROM queue
                WHERE status='queued'
                """
            )

            for row in rows:

                chat_id = str(row["chat_id"])

                if (
                    chat_id not in active_tracks
                    and chat_id not in starting_chats
                ):

                    await play_next(chat_id)

            await process_controls()

        except asyncio.CancelledError:
            raise

        except Exception:

            log.exception(
                "QUEUE WORKER ERROR"
            )

        await asyncio.sleep(
            POLL_INTERVAL
        )


# =====================================================
# RECOVERY
# =====================================================

def recover_queue():

    log.info("Recovering interrupted tracks")

    execute(
        """
        UPDATE queue
        SET status='queued'
        WHERE status IN ('starting', 'playing')
        """
    )


# =====================================================
# MAIN
# =====================================================

async def main():

    global stopping

    initialize_db()
    recover_queue()

    log.info("Connecting Telethon...")

    await client.start()

    me = await client.get_me()

    if not me:
        raise RuntimeError(
            "Telethon session authentication failed"
        )

    log.info(
        "Connected as @%s | ID %s",
        me.username or "no_username",
        me.id
    )

    log.info("Starting PyTgCalls...")

    calls.start()

    log.info("PyTgCalls started")

    worker = asyncio.create_task(
        queue_worker()
    )

    log.info(
        "MALIK MUSIC ASSISTANT READY"
    )

    try:

        await client.run_until_disconnected()

    finally:

        stopping = True

        worker.cancel()

        try:
            await worker
        except asyncio.CancelledError:
            pass

        for chat_id in list(active_tracks.keys()):

            try:
                await stop_track(
                    chat_id,
                    "stopped"
                )
            except Exception:
                log.exception(
                    "Shutdown playback error"
                )

        await client.disconnect()


# =====================================================
# ENTRY
# =====================================================

if __name__ == "__main__":

    try:

        asyncio.run(main())

    except KeyboardInterrupt:

        log.info(
            "Assistant stopped"
        )

    except Exception:

        log.exception(
            "FATAL ASSISTANT ERROR"
        )

        raise