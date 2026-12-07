import os
import asyncio
import logging
import sqlite3
from pathlib import Path

from pyrogram import Client
from pytgcalls import PyTgCalls
from pytgcalls import filters as call_filters
from pytgcalls.types import MediaStream, AudioQuality
from pytgcalls.types import StreamEnded


# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# CONFIGURATION
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

API_ID = int(os.getenv("API_ID", "0"))
API_HASH = os.getenv("API_HASH", "")
SESSION = os.getenv("ASSISTANT_SESSION", "")

DB_PATH = os.getenv(
    "DATABASE_PATH",
    "/app/data/malik_music.sqlite"
)

LOG_LEVEL = os.getenv("LOG_LEVEL", "INFO").upper()

logging.basicConfig(
    level=LOG_LEVEL,
    format="%(asctime)s | %(levelname)s | %(message)s"
)

log = logging.getLogger("MALIK-ASSISTANT")

if not API_ID or not API_HASH or not SESSION:
    raise RuntimeError(
        "Missing API_ID, API_HASH or ASSISTANT_SESSION!"
    )

Path(DB_PATH).parent.mkdir(parents=True, exist_ok=True)


# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# DATABASE
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

def connect_db():
    conn = sqlite3.connect(
        DB_PATH,
        timeout=30
    )
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=30000")
    return conn


def execute(query, params=()):
    with connect_db() as conn:
        cursor = conn.execute(query, params)
        conn.commit()
        return cursor


def fetch_one(query, params=()):
    with connect_db() as conn:
        return conn.execute(query, params).fetchone()


def fetch_all(query, params=()):
    with connect_db() as conn:
        return conn.execute(query, params).fetchall()


# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# TELEGRAM CLIENT
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

client = Client(
    name="malik_assistant",
    api_id=API_ID,
    api_hash=API_HASH,
    session_string=SESSION,
    in_memory=True
)

calls = PyTgCalls(client)

active_tracks = {}
chat_locks = {}


def get_lock(chat_id):
    if chat_id not in chat_locks:
        chat_locks[chat_id] = asyncio.Lock()

    return chat_locks[chat_id]


# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# QUEUE HELPERS
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

def get_next_track(chat_id):
    return fetch_one(
        """
        SELECT *
        FROM queue
        WHERE chat_id=?
        AND status='queued'
        ORDER BY created_at ASC, id ASC
        LIMIT 1
        """,
        (str(chat_id),)
    )


def update_track(queue_id, status):
    execute(
        "UPDATE queue SET status=? WHERE id=?",
        (status, queue_id)
    )


async def start_next(chat_id):

    chat_id = str(chat_id)

    async with get_lock(chat_id):

        if chat_id in active_tracks:
            return

        while True:

            track = get_next_track(chat_id)

            if not track:
                log.info("Queue finished: %s", chat_id)
                return

            queue_id = track["id"]
            youtube_url = track["preview_url"]

            update_track(queue_id, "playing")

            try:

                log.info(
                    "Starting: %s | %s",
                    track["title"],
                    chat_id
                )

                media = MediaStream(
                    youtube_url,
                    AudioQuality.HIGH,
                    ytdlp_parameters="--no-playlist"
                )

                await calls.play(
                    int(chat_id),
                    media
                )

                active_tracks[chat_id] = {
                    "queue_id": queue_id,
                    "title": track["title"],
                    "artist": track["artist"] or "Unknown",
                    "url": youtube_url,
                    "requested_by": track["requested_by"] or "Unknown"
                }

                log.info(
                    "Now playing: %s",
                    track["title"]
                )

                return

            except Exception as error:

                log.exception(
                    "Playback failed: %s",
                    track["title"]
                )

                update_track(queue_id, "failed")

                try:
                    await client.send_message(
                        int(chat_id),
                        "⚠️ Couldn't play this track. Trying the next song."
                    )
                except Exception:
                    pass


# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# STREAM END EVENT
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

@calls.on_update(call_filters.stream_end())
async def stream_finished(
    _: PyTgCalls,
    update: StreamEnded
):

    chat_id = str(update.chat_id)

    async with get_lock(chat_id):

        current = active_tracks.pop(
            chat_id,
            None
        )

        if current:
            update_track(
                current["queue_id"],
                "finished"
            )

            log.info(
                "Finished: %s",
                current["title"]
            )

    await start_next(chat_id)


# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# CONTROL PROCESSOR
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async def process_controls():

    controls = fetch_all(
        """
        SELECT *
        FROM controls
        WHERE processed=0
        ORDER BY id ASC
        LIMIT 30
        """
    )

    for control in controls:

        control_id = control["id"]
        chat_id = str(control["chat_id"])
        action = control["action"]

        try:

            current = active_tracks.get(chat_id)

            if action == "pause":

                await calls.pause(int(chat_id))

                log.info("Paused: %s", chat_id)

            elif action == "resume":

                await calls.resume(int(chat_id))

                log.info("Resumed: %s", chat_id)

            elif action == "skip":

                await calls.leave_call(int(chat_id))

                if current:
                    update_track(
                        current["queue_id"],
                        "skipped"
                    )

                    active_tracks.pop(chat_id, None)

                await start_next(chat_id)

            elif action == "stop":

                await calls.leave_call(int(chat_id))

                if current:
                    update_track(
                        current["queue_id"],
                        "stopped"
                    )

                    active_tracks.pop(chat_id, None)

                execute(
                    """
                    UPDATE queue
                    SET status='stopped'
                    WHERE chat_id=?
                    AND status='queued'
                    """,
                    (chat_id,)
                )

            elif action == "clearqueue":

                execute(
                    """
                    UPDATE queue
                    SET status='cancelled'
                    WHERE chat_id=?
                    AND status='queued'
                    """,
                    (chat_id,)
                )

            elif action == "shuffle":

                rows = fetch_all(
                    """
                    SELECT id
                    FROM queue
                    WHERE chat_id=?
                    AND status='queued'
                    ORDER BY RANDOM()
                    """,
                    (chat_id,)
                )

                import time

                base = int(time.time() * 1000)

                for position, row in enumerate(rows):
                    execute(
                        """
                        UPDATE queue
                        SET created_at=?
                        WHERE id=?
                        """,
                        (base + position, row["id"])
                    )

            elif action.startswith("volume:"):

                volume = int(
                    action.split(":", 1)[1]
                )

                await calls.change_volume_call(
                    int(chat_id),
                    volume
                )

            execute(
                "UPDATE controls SET processed=1 WHERE id=?",
                (control_id,)
            )

        except Exception:

            log.exception(
                "Control failed: %s | %s",
                action,
                chat_id
            )

            # Failed commands are marked processed to prevent
            # the same broken command from repeating forever.
            execute(
                "UPDATE controls SET processed=1 WHERE id=?",
                (control_id,)
            )


# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# QUEUE WORKER
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async def process_queues():

    rows = fetch_all(
        """
        SELECT DISTINCT chat_id
        FROM queue
        WHERE status='queued'
        """
    )

    for row in rows:

        chat_id = str(row["chat_id"])

        if chat_id not in active_tracks:
            await start_next(chat_id)


# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# STARTUP
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async def main():

    log.info("Starting MALIK MUSIC assistant...")

    await calls.start()

    me = await client.get_me()

    log.info(
        "Assistant logged in: @%s | ID: %s",
        me.username,
        me.id
    )

    # Recover unfinished tracks after a Railway restart.
    execute(
        """
        UPDATE queue
        SET status='queued'
        WHERE status='playing'
        """
    )

    while True:

        try:

            await process_controls()
            await process_queues()

        except Exception:

            log.exception("Main worker error")

        await asyncio.sleep(2)


if __name__ == "__main__":

    try:
        asyncio.run(main())

    except KeyboardInterrupt:
        log.info("Assistant stopped.")

    except Exception:
        log.exception("Assistant crashed.")
        raise