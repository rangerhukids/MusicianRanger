import os
import asyncio
import logging
import sqlite3

from pyrogram import Client, idle
from pytgcalls import PyTgCalls, filters
from pytgcalls.types import StreamEnded

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(message)s"
)

API_ID = int(os.environ["API_ID"])
API_HASH = os.environ["API_HASH"]
SESSION = os.environ["ASSISTANT_SESSION"]

DATABASE = os.getenv(
    "DATABASE_PATH",
    "/app/data/malik_music.sqlite"
)

assistant = Client(
    "malik_assistant",
    api_id=API_ID,
    api_hash=API_HASH,
    session_string=SESSION
)

calls = PyTgCalls(assistant)

playing = set()
locks = {}


def get_lock(chat_id):
    if chat_id not in locks:
        locks[chat_id] = asyncio.Lock()
    return locks[chat_id]


def connect_db():
    return sqlite3.connect(DATABASE, timeout=30)


def get_next_track(chat_id):
    con = connect_db()
    con.row_factory = sqlite3.Row

    try:
        return con.execute("""
            SELECT *
            FROM queue
            WHERE chat_id = ?
            AND status = 'queued'
            ORDER BY id ASC
            LIMIT 1
        """, (str(chat_id),)).fetchone()
    finally:
        con.close()


def update_track(track_id, status):
    con = connect_db()

    try:
        con.execute("""
            UPDATE queue
            SET status = ?
            WHERE id = ?
        """, (status, track_id))

        con.commit()
    finally:
        con.close()


def get_playing_track(chat_id):
    con = connect_db()
    con.row_factory = sqlite3.Row

    try:
        return con.execute("""
            SELECT *
            FROM queue
            WHERE chat_id = ?
            AND status = 'playing'
            ORDER BY id DESC
            LIMIT 1
        """, (str(chat_id),)).fetchone()
    finally:
        con.close()


async def play_next(chat_id):
    async with get_lock(chat_id):

        if chat_id in playing:
            return

        track = get_next_track(chat_id)

        if not track:
            logging.info("Queue empty: %s", chat_id)
            return

        audio_url = track["preview_url"]

        if not audio_url:
            update_track(track["id"], "failed")
            return

        try:
            await calls.play(
                int(chat_id),
                audio_url
            )

            update_track(track["id"], "playing")
            playing.add(chat_id)

            logging.info(
                "Playing track %s in %s",
                track["title"],
                chat_id
            )

        except Exception:
            logging.exception(
                "Playback failed in group %s",
                chat_id
            )

            update_track(track["id"], "failed")


@calls.on_update(filters.stream_end())
async def stream_finished(_, update: StreamEnded):
    chat_id = str(update.chat_id)

    async with get_lock(chat_id):
        track = get_playing_track(chat_id)

        if track:
            update_track(track["id"], "finished")

        playing.discard(chat_id)

    await play_next(chat_id)


async def process_controls():
    while True:
        con = connect_db()
        con.row_factory = sqlite3.Row

        try:
            controls = con.execute("""
                SELECT *
                FROM controls
                WHERE processed = 0
                ORDER BY id ASC
                LIMIT 50
            """).fetchall()

            for control in controls:
                chat_id = int(control["chat_id"])
                action = control["action"]

                try:
                    if action == "pause":
                        await calls.pause(chat_id)

                    elif action == "resume":
                        await calls.resume(chat_id)

                    elif action == "skip":
                        async with get_lock(chat_id):
                            track = get_playing_track(chat_id)

                            if track:
                                update_track(track["id"], "finished")

                            playing.discard(chat_id)

                            await calls.leave_call(chat_id)

                        await play_next(chat_id)

                    elif action == "stop":
                        async with get_lock(chat_id):
                            track = get_playing_track(chat_id)

                            if track:
                                update_track(track["id"], "stopped")

                            playing.discard(chat_id)

                            await calls.leave_call(chat_id)

                    elif action == "clearqueue":
                        pass

                    elif action == "shuffle":
                        pass

                    elif action.startswith("volume:"):
                        volume = int(action.split(":")[1])

                        await calls.change_volume_call(
                            chat_id,
                            volume
                        )

                    con.execute("""
                        UPDATE controls
                        SET processed = 1
                        WHERE id = ?
                    """, (control["id"],))

                except Exception:
                    logging.exception(
                        "Control failed: %s",
                        action
                    )

                    con.execute("""
                        UPDATE controls
                        SET processed = 1
                        WHERE id = ?
                    """, (control["id"],))

            con.commit()

        except Exception:
            logging.exception("Control worker error")

        finally:
            con.close()

        await asyncio.sleep(1)


async def process_queues():
    while True:
        con = connect_db()

        try:
            groups = con.execute("""
                SELECT DISTINCT chat_id
                FROM queue
                WHERE status = 'queued'
            """).fetchall()

            for row in groups:
                chat_id = int(row[0])

                if chat_id not in playing:
                    await play_next(chat_id)

        except Exception:
            logging.exception("Queue worker error")

        finally:
            con.close()

        await asyncio.sleep(3)


async def main():
    logging.info("Starting Malik Music assistant...")

    await assistant.start()
    await calls.start()

    logging.info("Assistant connected to Telegram.")

    asyncio.create_task(process_controls())
    asyncio.create_task(process_queues())

    await idle()

    await calls.stop()
    await assistant.stop()


if __name__ == "__main__":
    asyncio.run(main())
