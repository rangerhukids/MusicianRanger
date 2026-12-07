import os
import time
import logging
import sqlite3
import threading

from pyrogram import Client
from pytgcalls import PyTgCalls

API_ID = int(os.getenv("API_ID", "0"))
API_HASH = os.getenv("API_HASH", "")
SESSION = os.getenv("ASSISTANT_SESSION", "")

DB_PATH = os.getenv(
    "DATABASE_PATH",
    "/app/data/malik_music.sqlite"
)

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(message)s"
)

log = logging.getLogger("malik-assistant")

if not API_ID or not API_HASH or not SESSION:
    raise RuntimeError(
        "API_ID, API_HASH and ASSISTANT_SESSION are required."
    )


def connect_db():
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    return conn


client = Client(
    "malik_assistant",
    api_id=API_ID,
    api_hash=API_HASH,
    session_string=SESSION
)

calls = PyTgCalls(client)

active = {}
active_lock = threading.Lock()


def mark_status(queue_id, status):
    with connect_db() as conn:
        conn.execute(
            "UPDATE queue SET status=? WHERE id=?",
            (status, queue_id)
        )
        conn.commit()


def next_track(chat_id):
    with connect_db() as conn:
        row = conn.execute(
            """
            SELECT * FROM queue
            WHERE chat_id=? AND status='queued'
            ORDER BY id LIMIT 1
            """,
            (str(chat_id),)
        ).fetchone()

        if row:
            conn.execute(
                "UPDATE queue SET status='playing' WHERE id=?",
                (row["id"],)
            )
            conn.commit()

        return dict(row) if row else None


def start_track(chat_id):
    track = next_track(chat_id)

    if not track:
        with active_lock:
            active.pop(str(chat_id), None)
        return

    try:
        calls.play(int(chat_id), track["preview_url"])

        with active_lock:
            active[str(chat_id)] = {
                "queue_id": track["id"],
                "started": time.time(),
                "duration": int(track["duration"] or 30)
            }

        log.info("Playing %s in %s", track["title"], chat_id)

    except Exception:
        log.exception("Playback failed in %s", chat_id)
        mark_status(track["id"], "failed")


def process_controls():
    with connect_db() as conn:
        controls = conn.execute(
            """
            SELECT * FROM controls
            WHERE processed=0
            ORDER BY id LIMIT 50
            """
        ).fetchall()

        for control in controls:
            chat_id = str(control["chat_id"])
            action = control["action"]

            try:
                if action == "pause":
                    calls.pause(int(chat_id))

                elif action == "resume":
                    calls.resume(int(chat_id))

                elif action in ("skip", "stop"):
                    calls.leave_call(int(chat_id))

                    with active_lock:
                        current = active.pop(chat_id, None)

                    if current:
                        mark_status(
                            current["queue_id"],
                            "skipped" if action == "skip" else "stopped"
                        )

                    if action == "skip":
                        start_track(chat_id)

                    elif action == "stop":
                        with connect_db() as qdb:
                            qdb.execute(
                                """
                                UPDATE queue
                                SET status='stopped'
                                WHERE chat_id=? AND status='queued'
                                """,
                                (chat_id,)
                            )
                            qdb.commit()

                elif action == "clearqueue":
                    pass

                elif action.startswith("volume:"):
                    volume = int(action.split(":", 1)[1])
                    calls.change_volume_call(int(chat_id), volume)

            except Exception:
                log.exception(
                    "Control failed: %s for %s",
                    action,
                    chat_id
                )

            conn.execute(
                "UPDATE controls SET processed=1 WHERE id=?",
                (control["id"],)
            )

        conn.commit()


def process_queues():
    with connect_db() as conn:
        groups = conn.execute(
            """
            SELECT DISTINCT chat_id FROM queue
            WHERE status='queued'
            """
        ).fetchall()

    for row in groups:
        chat_id = str(row["chat_id"])

        with active_lock:
            is_active = chat_id in active

        if not is_active:
            start_track(chat_id)

    now = time.time()
    finished = []

    with active_lock:
        for chat_id, item in list(active.items()):
            if now - item["started"] >= item["duration"] + 3:
                finished.append((chat_id, item))

    for chat_id, item in finished:
        try:
            calls.leave_call(int(chat_id))
        except Exception:
            pass

        mark_status(item["queue_id"], "finished")

        with active_lock:
            active.pop(chat_id, None)

        start_track(chat_id)


def main():
    log.info("Starting Malik Music assistant...")

    client.start()
    calls.start()

    me = client.get_me()

    log.info(
        "Assistant logged in as @%s (%s)",
        me.username,
        me.id
    )

    while True:
        try:
            process_controls()
            process_queues()

        except Exception:
            log.exception("Assistant loop error")

        time.sleep(2)


if __name__ == "__main__":
    main()
