import os
import time
import sqlite3
import asyncio
import logging
import signal
from pathlib import Path

import yt_dlp

from telethon import TelegramClient
from telethon.sessions import StringSession

from pytgcalls import PyTgCalls
from pytgcalls import filters as call_filters
from pytgcalls.types import StreamEnded


# =========================================================
# CONFIGURATION
# =========================================================

API_ID = int(os.getenv("API_ID", "0"))
API_HASH = os.getenv("API_HASH", "")
SESSION = os.getenv("ASSISTANT_SESSION", "")

DB_PATH = os.getenv(
    "DATABASE_PATH",
    "/app/data/malik_music.sqlite"
)

LOG_LEVEL = os.getenv("LOG_LEVEL", "INFO").upper()

POLL_INTERVAL = 1

Path(DB_PATH).parent.mkdir(
    parents=True,
    exist_ok=True
)


# =========================================================
# LOGGING
# =========================================================

logging.basicConfig(
    level=getattr(logging, LOG_LEVEL, logging.INFO),
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s"
)

log = logging.getLogger("MALIK-MUSIC")


# =========================================================
# VALIDATION
# =========================================================

if API_ID <= 0:
    raise RuntimeError("API_ID missing or invalid")

if not API_HASH:
    raise RuntimeError("API_HASH missing")

if not SESSION:
    raise RuntimeError("ASSISTANT_SESSION missing")


# =========================================================
# TELETHON CLIENT
# =========================================================

client = TelegramClient(
    StringSession(SESSION),
    API_ID,
    API_HASH
)

calls = PyTgCalls(client)

loop = None

active_tracks = {}

shutting_down = False


# =========================================================
# DATABASE
# =========================================================

def db_connect():

    conn = sqlite3.connect(
        DB_PATH,
        timeout=30
    )

    conn.row_factory = sqlite3.Row

    conn.execute(
        "PRAGMA busy_timeout=30000"
    )

    return conn


def db_execute(query, params=()):

    with db_connect() as conn:

        cursor = conn.execute(
            query,
            params
        )

        conn.commit()

        return cursor.rowcount


def db_fetchall(query, params=()):

    with db_connect() as conn:

        return conn.execute(
            query,
            params
        ).fetchall()


def initialize_database():

    with db_connect() as conn:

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


def update_status(queue_id, status, duration=None):

    if duration is None:

        db_execute(
            """
            UPDATE queue
            SET status=?
            WHERE id=?
            """,
            (status, queue_id)
        )

    else:

        db_execute(
            """
            UPDATE queue
            SET status=?, duration=?
            WHERE id=?
            """,
            (status, int(duration), queue_id)
        )


# =========================================================
# ASYNC LOOP BRIDGE
# =========================================================

def run_async(coro):

    if loop is None:
        raise RuntimeError("Event loop is not initialized")

    return loop.run_until_complete(coro)


# =========================================================
# YOUTUBE STREAM RESOLVER
# =========================================================

def resolve_youtube(url):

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
                "YouTube returned no media information"
            )

        stream_url = info.get("url")

        if not stream_url:

            formats = (
                info.get("requested_formats")
                or info.get("formats")
                or []
            )

            audio_format = next(
                (
                    item
                    for item in reversed(formats)
                    if item.get("acodec") != "none"
                    and item.get("url")
                ),
                None
            )

            if audio_format:
                stream_url = audio_format["url"]

        if not stream_url:
            raise RuntimeError(
                "Playable audio stream not found"
            )

        duration = int(
            info.get("duration") or 0
        )

        return stream_url, duration


# =========================================================
# QUEUE MANAGEMENT
# =========================================================

def claim_next_track(chat_id):

    with db_connect() as conn:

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
            WHERE id=?
              AND status='queued'
            """,
            (row["id"],)
        )

        if result.rowcount != 1:

            conn.rollback()

            return None

        conn.commit()

        return dict(row)


# =========================================================
# PLAYBACK
# =========================================================

async def start_track(chat_id):

    chat_id = str(chat_id)

    if chat_id in active_tracks:
        return False

    track = claim_next_track(chat_id)

    if not track:
        return False

    queue_id = track["id"]

    try:

        log.info(
            "Resolving track: %s",
            track["title"]
        )

        stream_url, duration = await asyncio.to_thread(
            resolve_youtube,
            track["preview_url"]
        )

        await calls.play(
            int(chat_id),
            stream_url
        )

        active_tracks[chat_id] = {
            "queue_id": queue_id,
            "title": track["title"],
            "started_at": time.monotonic(),
            "duration": duration
        }

        update_status(
            queue_id,
            "playing",
            duration
        )

        log.info(
            "PLAYING | chat=%s | track=%s",
            chat_id,
            track["title"]
        )

        return True

    except Exception:

        log.exception(
            "Track playback failed: %s",
            track["title"]
        )

        update_status(
            queue_id,
            "failed"
        )

        active_tracks.pop(
            chat_id,
            None
        )

        return False


async def stop_active(chat_id, status="stopped"):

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

        log.debug(
            "Voice chat leave ignored for %s",
            chat_id,
            exc_info=True
        )

    if track:

        update_status(
            track["queue_id"],
            status
        )


async def start_next(chat_id):

    chat_id = str(chat_id)

    if chat_id in active_tracks:
        return

    # Failed tracks are skipped automatically.
    for _ in range(5):

        started = await start_track(chat_id)

        if started:
            return

        rows = db_fetchall(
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


# =========================================================
# STREAM END EVENT
# =========================================================

@calls.on_update(
    call_filters.stream_end()
)
async def stream_end_handler(_, update: StreamEnded):

    chat_id = str(update.chat_id)

    log.info(
        "STREAM ENDED | chat=%s",
        chat_id
    )

    track = active_tracks.pop(
        chat_id,
        None
    )

    if track:

        update_status(
            track["queue_id"],
            "finished"
        )

    await start_next(chat_id)


# =========================================================
# CONTROL PROCESSOR
# =========================================================

async def process_controls():

    rows = db_fetchall(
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

        chat_id = str(
            row["chat_id"]
        )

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

                await stop_active(
                    chat_id,
                    "skipped"
                )

                await start_next(
                    chat_id
                )

            elif action == "stop":

                await stop_active(
                    chat_id,
                    "stopped"
                )

                db_execute(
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

                with db_connect() as conn:

                    rows_to_shuffle = conn.execute(
                        """
                        SELECT id
                        FROM queue
                        WHERE chat_id=?
                          AND status='queued'
                        ORDER BY RANDOM()
                        """,
                        (chat_id,)
                    ).fetchall()

                    timestamp = int(
                        time.time() * 1000
                    )

                    for index, item in enumerate(
                        rows_to_shuffle
                    ):

                        conn.execute(
                            """
                            UPDATE queue
                            SET created_at=?
                            WHERE id=?
                            """,
                            (
                                timestamp + index,
                                item["id"]
                            )
                        )

                    conn.commit()

            else:

                log.warning(
                    "Unknown control: %s",
                    action
                )

        except Exception:

            log.exception(
                "Control failed: %s",
                action
            )

        finally:

            db_execute(
                """
                UPDATE controls
                SET processed=1
                WHERE id=?
                """,
                (control_id,)
            )


# =========================================================
# QUEUE WATCHER
# =========================================================

async def process_queues():

    rows = db_fetchall(
        """
        SELECT DISTINCT chat_id
        FROM queue
        WHERE status='queued'
        """
    )

    for row in rows:

        chat_id = str(
            row["chat_id"]
        )

        if chat_id not in active_tracks:

            await start_next(
                chat_id
            )


# =========================================================
# RECOVERY
# =========================================================

def recover_database():

    log.info(
        "Recovering interrupted queue items..."
    )

    db_execute(
        """
        UPDATE queue
        SET status='queued'
        WHERE status IN ('starting', 'playing')
        """
    )

    db_execute(
        """
        UPDATE controls
        SET processed=1
        WHERE processed IS NULL
        """
    )


# =========================================================
# MAIN
# =========================================================

def main():

    global loop
    global shutting_down

    log.info(
        "Starting Malik Music Telethon assistant..."
    )

    initialize_database()

    recover_database()

    # Start Telethon client.
    client.start()

    # Use the same Telethon event loop.
    loop = client.loop

    # IMPORTANT:
    # get_me() returns a coroutine.
    # Resolve it through the client's event loop.
    me = loop.run_until_complete(
        client.get_me()
    )

    if me is None:
        raise RuntimeError(
            "Telethon could not identify the logged-in account"
        )

    log.info(
        "Telethon connected | username=@%s | id=%s",
        me.username or "no_username",
        me.id
    )

    # Start PyTgCalls.
    calls.start()

    log.info(
        "PyTgCalls started successfully"
    )

    log.info(
        "Malik Music assistant is ready."
    )

    while not shutting_down:

        try:

            run_async(
                process_controls()
            )

            run_async(
                process_queues()
            )

        except KeyboardInterrupt:

            break

        except Exception:

            log.exception(
                "Main assistant loop error"
            )

        time.sleep(
            POLL_INTERVAL
        )


# =========================================================
# SHUTDOWN
# =========================================================

def shutdown():

    global shutting_down

    if shutting_down:
        return

    shutting_down = True

    log.info(
        "Shutting down Malik Music..."
    )

    if loop is not None:

        for chat_id in list(active_tracks.keys()):

            try:

                run_async(
                    stop_active(
                        chat_id,
                        "stopped"
                    )
                )

            except Exception:

                log.exception(
                    "Could not stop chat %s",
                    chat_id
                )

    try:

        calls.stop()

    except Exception:

        log.exception(
            "PyTgCalls shutdown error"
        )

    try:

        client.disconnect()

    except Exception:

        log.exception(
            "Telethon shutdown error"
        )

    log.info(
        "Assistant shutdown complete."
    )


# =========================================================
# ENTRY POINT
# =========================================================

if __name__ == "__main__":

    try:

        main()

    except KeyboardInterrupt:

        log.info(
            "Keyboard interrupt received"
        )

    except Exception:

        log.exception(
            "FATAL ASSISTANT STARTUP ERROR"
        )

        raise

    finally:

        shutdown()