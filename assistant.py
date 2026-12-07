import os
import time
import sqlite3
import logging
from pathlib import Path

import yt_dlp
from telethon import TelegramClient
from telethon.sessions import StringSession
from pytgcalls import PyTgCalls

API_ID = int(os.getenv('API_ID', '0'))
API_HASH = os.getenv('API_HASH', '')
SESSION = os.getenv('ASSISTANT_SESSION', '')
DB_PATH = os.getenv('DATABASE_PATH', '/app/data/malik_music.sqlite')
LOG_LEVEL = os.getenv('LOG_LEVEL', 'INFO').upper()

logging.basicConfig(
    level=LOG_LEVEL,
    format='%(asctime)s %(levelname)s %(message)s'
)

log = logging.getLogger('malik-assistant')

if not API_ID or not API_HASH or not SESSION:
    raise RuntimeError(
        'Missing API_ID, API_HASH or Telethon ASSISTANT_SESSION.'
    )

Path(DB_PATH).parent.mkdir(parents=True, exist_ok=True)

client = TelegramClient(
    StringSession(SESSION),
    API_ID,
    API_HASH
)

calls = PyTgCalls(client)
active = {}


def run(coro):
    return client.loop.run_until_complete(coro)


def db_connect():
    conn = sqlite3.connect(DB_PATH, timeout=20)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA busy_timeout=20000')
    return conn


def set_status(queue_id, status, duration=None):
    with db_connect() as conn:
        if duration is None:
            conn.execute(
                'UPDATE queue SET status=? WHERE id=?',
                (status, queue_id)
            )
        else:
            conn.execute(
                'UPDATE queue SET status=?, duration=? WHERE id=?',
                (status, int(duration), queue_id)
            )

        conn.commit()


def claim_next(chat_id):
    with db_connect() as conn:
        conn.execute('BEGIN IMMEDIATE')

        row = conn.execute(
            """
            SELECT *
            FROM queue
            WHERE chat_id=? AND status='queued'
            ORDER BY created_at, id
            LIMIT 1
            """,
            (str(chat_id),)
        ).fetchone()

        if row:
            updated = conn.execute(
                """
                UPDATE queue
                SET status='starting'
                WHERE id=? AND status='queued'
                """,
                (row['id'],)
            ).rowcount

            if not updated:
                conn.rollback()
                return None

            conn.commit()
            return dict(row)

        conn.commit()
        return None


def resolve_youtube(watch_url):
    options = {
        'format': 'bestaudio/best',
        'quiet': True,
        'no_warnings': True,
        'noplaylist': True,
        'socket_timeout': 20,
        'retries': 2,
        'fragment_retries': 2,
        'extractor_retries': 2,
    }

    with yt_dlp.YoutubeDL(options) as ydl:
        info = ydl.extract_info(watch_url, download=False)

        if not info:
            raise RuntimeError(
                'YouTube did not return media information.'
            )

        stream_url = info.get('url')

        if not stream_url:
            formats = (
                info.get('requested_formats')
                or info.get('formats')
                or []
            )

            audio = next(
                (
                    f for f in reversed(formats)
                    if f.get('acodec') != 'none' and f.get('url')
                ),
                None
            )

            stream_url = audio.get('url') if audio else None

        if not stream_url:
            raise RuntimeError('No playable audio stream found.')

        return stream_url, int(info.get('duration') or 0)


def start_track(chat_id):
    track = claim_next(chat_id)

    if not track:
        return False

    try:
        stream_url, duration = resolve_youtube(
            track['preview_url']
        )

        run(calls.play(int(chat_id), stream_url))

        set_status(
            track['id'],
            'playing',
            duration
        )

        active[str(chat_id)] = {
            'queue_id': track['id'],
            'started_at': time.monotonic(),
            'duration': duration,
            'title': track['title'],
        }

        log.info(
            'Playback started: %s | chat=%s | duration=%s',
            track['title'],
            chat_id,
            duration
        )

        return True

    except Exception as exc:
        log.exception(
            'Playback failed for queue item %s: %s',
            track['id'],
            exc
        )

        set_status(track['id'], 'failed')
        return False


def stop_active(chat_id, final_status):
    item = active.pop(str(chat_id), None)

    try:
        run(calls.leave_call(int(chat_id)))
    except Exception:
        log.debug(
            'leave_call ignored for %s',
            chat_id,
            exc_info=True
        )

    if item:
        set_status(item['queue_id'], final_status)


def process_controls():
    with db_connect() as conn:
        rows = conn.execute(
            """
            SELECT *
            FROM controls
            WHERE processed=0
            ORDER BY id
            LIMIT 40
            """
        ).fetchall()

    for row in rows:
        chat_id = str(row['chat_id'])
        action = row['action']

        try:
            if action == 'pause':
                run(calls.pause(int(chat_id)))

            elif action == 'resume':
                run(calls.resume(int(chat_id)))

            elif action == 'skip':
                stop_active(chat_id, 'skipped')
                start_track(chat_id)

            elif action == 'stop':
                stop_active(chat_id, 'stopped')

                with db_connect() as conn:
                    conn.execute(
                        """
                        UPDATE queue
                        SET status='stopped'
                        WHERE chat_id=? AND status='queued'
                        """,
                        (chat_id,)
                    )
                    conn.commit()

            elif action.startswith('volume:'):
                volume = int(action.split(':', 1)[1])
                run(calls.change_volume_call(
                    int(chat_id),
                    volume
                ))

            elif action == 'shuffle':
                with db_connect() as conn:
                    rows_to_shuffle = conn.execute(
                        """
                        SELECT id
                        FROM queue
                        WHERE chat_id=? AND status='queued'
                        ORDER BY RANDOM()
                        """,
                        (chat_id,)
                    ).fetchall()

                    now = int(time.time() * 1000)

                    for index, item in enumerate(rows_to_shuffle):
                        conn.execute(
                            """
                            UPDATE queue
                            SET created_at=?
                            WHERE id=?
                            """,
                            (now + index, item['id'])
                        )

                    conn.commit()

            log.info(
                'Control processed: %s chat=%s',
                action,
                chat_id
            )

        except Exception:
            log.exception(
                'Control failed: %s chat=%s',
                action,
                chat_id
            )

        finally:
            with db_connect() as conn:
                conn.execute(
                    'UPDATE controls SET processed=1 WHERE id=?',
                    (row['id'],)
                )
                conn.commit()


def process_queues():
    with db_connect() as conn:
        chats = conn.execute(
            """
            SELECT DISTINCT chat_id
            FROM queue
            WHERE status='queued'
            """
        ).fetchall()

    for row in chats:
        chat_id = str(row['chat_id'])

        if chat_id not in active:
            start_track(chat_id)

    now = time.monotonic()
    finished = []

    for chat_id, item in list(active.items()):
        duration = item['duration']

        if duration > 0 and now - item['started_at'] >= duration + 3:
            finished.append(chat_id)

    for chat_id in finished:
        stop_active(chat_id, 'finished')
        start_track(chat_id)


def main():
    log.info('Starting Malik Music Telethon assistant...')

    client.start()
    run(calls.start())

    me = run(client.get_me())

    log.info(
        'Telethon session active as @%s (%s)',
        me.username or 'no_username',
        me.id
    )

    log.info(
        'Assistant ready. Make sure it is in the group '
        'and the voice chat is active.'
    )

    while True:
        try:
            process_controls()
            process_queues()

        except Exception:
            log.exception('Assistant loop error')

        time.sleep(1)


if __name__ == '__main__':
    try:
        main()

    except KeyboardInterrupt:
        log.info('Assistant shutting down...')

    finally:
        try:
            calls.stop()
        except Exception:
            pass

        try:
            client.disconnect()
        except Exception:
            pass