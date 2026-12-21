from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import ssl
import urllib.error
import urllib.request
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone
from email.utils import formatdate
from typing import Any

from .config import Settings
from .models import RecognitionItem
from .recognizer import Recognizer

logger = logging.getLogger("uvicorn.error")

OCR_JETSTREAM_STREAM = "OCR_JOBS"
OCR_IMAGE_BUCKET = "ocr_images"
OCR_SUBJECT_PREFIX = "ocr.jobs.v1"
OCR_RECOGNIZE_SUBJECT = f"{OCR_SUBJECT_PREFIX}.recognize"
OCR_RESULT_ITEM_SUBJECT = "ocr.results.v1.item"
OCR_WORKER_HEARTBEAT_SUBJECT = "ocr.workers.v1.heartbeat"
OCR_WORKER_PING_SUBJECT = "ocr.workers.v1.ping"
OCR_CONSUMER_NAME = "ocr_workers"

RESULT_SEND_ATTEMPTS = 3
RESULT_SEND_TIMEOUT_SECONDS = 15.0
PULL_FETCH_TIMEOUT_SECONDS = 5.0
IN_PROGRESS_INTERVAL_SECONDS = 30.0


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class OcrNatsWorker:
    def __init__(
        self,
        settings: Settings,
        recognizer: Recognizer,
        semaphore: asyncio.Semaphore,
        *,
        connect_fn: Callable[..., Awaitable[Any]] | None = None,
    ) -> None:
        self._settings = settings
        self._recognizer = recognizer
        self._semaphore = semaphore
        self._connect_fn = connect_fn
        self._enabled = bool(settings.nats_url.strip())
        self._worker_id = settings.worker_id or "ocr-worker"
        self._stop_event = asyncio.Event()
        self._runner_task: asyncio.Task[None] | None = None
        self._inflight_tasks: set[asyncio.Task[None]] = set()
        self._nc: Any = None
        self._obj_store: Any = None
        self._connected = False
        self._last_error: str | None = None
        self._processed_count = 0
        self._error_count = 0

    @property
    def enabled(self) -> bool:
        return self._enabled

    def status(self) -> dict[str, object]:
        live_connected = (
            bool(getattr(self._nc, "is_connected", self._connected))
            if self._nc is not None
            else False
        )
        return {
            "enabled": self._enabled,
            "connected": live_connected,
            "workerId": self._worker_id,
            "activeTasks": len(self._inflight_tasks),
            "processedCount": self._processed_count,
            "errorCount": self._error_count,
            "lastError": self._last_error,
        }

    async def start(self) -> None:
        if not self._enabled or self._runner_task is not None:
            return
        self._stop_event.clear()
        self._runner_task = asyncio.create_task(
            self._supervisor_loop(),
            name="ocr-nats-worker",
        )

    async def stop(self) -> None:
        self._stop_event.set()
        if self._runner_task is not None:
            self._runner_task.cancel()
            try:
                await self._runner_task
            except asyncio.CancelledError:
                pass
            self._runner_task = None
        if self._inflight_tasks:
            await asyncio.gather(*self._inflight_tasks, return_exceptions=True)
            self._inflight_tasks.clear()
        await self._close_connection()

    async def _supervisor_loop(self) -> None:
        backoff = 2.0
        while not self._stop_event.is_set():
            try:
                await self._run_session()
                backoff = 2.0
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._connected = False
                self._last_error = str(exc)
                logger.warning(
                    "OCR NATS worker session error (%s); retrying in %.1fs",
                    exc,
                    backoff,
                )
                await self._close_connection()
                try:
                    await asyncio.wait_for(
                        self._stop_event.wait(), timeout=backoff
                    )
                except asyncio.TimeoutError:
                    pass
                backoff = min(backoff * 2.0, 15.0)

    async def _run_session(self) -> None:
        import nats
        from nats.js.api import (
            AckPolicy,
            ConsumerConfig,
            DiscardPolicy,
            ObjectStoreConfig,
            RetentionPolicy,
            StorageType,
            StreamConfig,
        )
        from nats.js.errors import BucketNotFoundError, NotFoundError

        connect_fn = self._connect_fn or nats.connect
        servers = [
            item.strip()
            for item in self._settings.nats_url.split(",")
            if item.strip()
        ]
        options: dict[str, Any] = {
            "servers": servers,
            "name": self._worker_id,
            "max_reconnect_attempts": -1,
            "reconnect_time_wait": 2,
            "ping_interval": 10,
            "max_outstanding_pings": 2,
            "error_cb": self._on_nats_error,
            "disconnected_cb": self._on_nats_disconnected,
            "reconnected_cb": self._on_nats_reconnected,
        }
        if self._settings.nats_token:
            options["token"] = self._settings.nats_token
        if self._settings.nats_tls_enabled or self._settings.nats_tls_servername:
            options["tls"] = ssl.create_default_context()
            if self._settings.nats_tls_servername:
                options["tls_hostname"] = self._settings.nats_tls_servername

        nc = await connect_fn(**options)
        self._nc = nc
        self._connected = True
        self._last_error = None
        logger.info(
            "OCR NATS worker connected workerId=%s servers=%s",
            self._worker_id,
            ",".join(servers),
        )

        js = nc.jetstream()
        try:
            await js.stream_info(OCR_JETSTREAM_STREAM)
        except NotFoundError:
            await js.add_stream(
                StreamConfig(
                    name=OCR_JETSTREAM_STREAM,
                    subjects=[f"{OCR_SUBJECT_PREFIX}.>"],
                    retention=RetentionPolicy.WORK_QUEUE,
                    storage=StorageType.FILE,
                    discard=DiscardPolicy.OLD,
                    max_age=15 * 60,
                    duplicate_window=2 * 60,
                    max_msgs=2_000,
                    max_bytes=16 * 1024 * 1024,
                )
            )
            logger.info("Created JetStream stream %s", OCR_JETSTREAM_STREAM)

        try:
            obj_store = await js.object_store(OCR_IMAGE_BUCKET)
        except (BucketNotFoundError, NotFoundError):
            obj_store = await js.create_object_store(
                bucket=OCR_IMAGE_BUCKET,
                config=ObjectStoreConfig(
                    description="Temporary score screenshots awaiting OCR recognition",
                    storage=StorageType.FILE,
                    ttl=15 * 60,
                    max_bytes=64 * 1024 * 1024,
                    replicas=1,
                ),
            )
            logger.info("Created NATS Object Store bucket %s", OCR_IMAGE_BUCKET)
        self._obj_store = obj_store

        psub = await js.pull_subscribe(
            OCR_RECOGNIZE_SUBJECT,
            durable=OCR_CONSUMER_NAME,
            stream=OCR_JETSTREAM_STREAM,
            config=ConsumerConfig(
                durable_name=OCR_CONSUMER_NAME,
                ack_policy=AckPolicy.EXPLICIT,
                ack_wait=self._settings.nats_ack_wait_seconds,
                max_deliver=4,
                max_ack_pending=max(self._settings.concurrency * 4, 8),
            ),
        )

        ping_sub = await nc.subscribe(
            OCR_WORKER_PING_SUBJECT,
            cb=self._handle_ping,
        )
        heartbeat_task = asyncio.create_task(
            self._heartbeat_loop(), name="ocr-nats-heartbeat"
        )
        await self._publish_heartbeat()

        try:
            await self._consume_loop(psub)
        finally:
            heartbeat_task.cancel()
            try:
                await heartbeat_task
            except asyncio.CancelledError:
                pass
            try:
                await ping_sub.unsubscribe()
            except Exception:
                pass

    async def _consume_loop(self, psub: Any) -> None:
        while not self._stop_event.is_set():
            capacity = max(
                1, self._settings.concurrency - len(self._inflight_tasks)
            )
            if len(self._inflight_tasks) >= self._settings.concurrency:
                await asyncio.sleep(0.05)
                continue
            try:
                msgs = await psub.fetch(
                    batch=capacity,
                    timeout=PULL_FETCH_TIMEOUT_SECONDS,
                )
            except asyncio.TimeoutError:
                continue
            except Exception as exc:
                if "timeout" in str(exc).lower():
                    continue
                raise

            for msg in msgs:
                task = asyncio.create_task(self.process_message(msg))
                self._inflight_tasks.add(task)
                task.add_done_callback(self._inflight_tasks.discard)

    async def process_message(self, msg: Any) -> None:
        raw_text = msg.data.decode("utf-8", errors="replace")
        try:
            job = json.loads(raw_text)
        except json.JSONDecodeError:
            logger.warning("Dropping malformed OCR job message")
            await msg.term()
            return

        job_id = str(job.get("jobId") or "")
        index = int(job.get("index", 0))
        total_images = int(job.get("totalImages", 1))
        filename = str(job.get("filename") or f"image-{index + 1}")
        object_key = str(job.get("objectKey") or "")
        storage = str(job.get("storage") or "nats").strip().lower()

        if not job_id or not object_key:
            logger.warning("Dropping incomplete OCR job message: %s", raw_text)
            await msg.term()
            return

        in_progress_task = asyncio.create_task(self._keep_in_progress(msg))
        try:
            item = await self._recognize_object(
                object_key, filename, index, storage=storage
            )
        finally:
            in_progress_task.cancel()
            try:
                await in_progress_task
            except asyncio.CancelledError:
                pass

        result_payload = {
            "jobId": job_id,
            "index": index,
            "totalImages": total_images,
            "workerId": self._worker_id,
            "item": item.model_dump(),
        }
        delivered = await self._send_result_with_retry(result_payload)
        if delivered:
            self._processed_count += 1
            await msg.ack()
            await self._delete_object_best_effort(object_key, storage=storage)
        else:
            self._error_count += 1
            logger.warning(
                "Backend did not acknowledge OCR result job=%s index=%d; naking",
                job_id,
                index,
            )
            await msg.nak(delay=3)

    def _oss_enabled(self) -> bool:
        return bool(
            self._settings.oss_bucket
            and self._settings.oss_endpoint
            and self._settings.oss_access_key_id
            and self._settings.oss_access_key_secret
        )

    def _oss_request_sync(self, method: str, object_key: str) -> bytes:
        clean_key = object_key.lstrip("/")
        if not clean_key.startswith("ocr-tmp/"):
            raise ValueError(f"Refusing OSS access outside ocr-tmp/: {clean_key}")
        if not self._oss_enabled():
            raise RuntimeError("OSS credentials are not configured on OCR worker")
        date_str = formatdate(usegmt=True)
        canon_res = f"/{self._settings.oss_bucket}/{clean_key}"
        string_to_sign = f"{method}\n\n\n{date_str}\n{canon_res}"
        sig = base64.b64encode(
            hmac.new(
                self._settings.oss_access_key_secret.encode("utf-8"),
                string_to_sign.encode("utf-8"),
                hashlib.sha1,
            ).digest()
        ).decode("ascii")
        url = f"https://{self._settings.oss_bucket}.{self._settings.oss_endpoint}/{clean_key}"
        req = urllib.request.Request(
            url,
            method=method,
            headers={
                "Date": date_str,
                "Authorization": f"OSS {self._settings.oss_access_key_id}:{sig}",
            },
        )
        # Bypass any local Clash proxy for direct domestic Aliyun OSS access.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=20) as resp:
            if method == "GET":
                data = resp.read(self._settings.max_file_bytes + 1)
                if len(data) > self._settings.max_file_bytes:
                    raise ValueError("OCR image exceeds max_file_bytes")
                return data
            return b""

    async def _recognize_object(
        self,
        object_key: str,
        filename: str,
        index: int,
        *,
        storage: str = "nats",
    ) -> RecognitionItem:
        try:
            if storage == "oss":
                body = await asyncio.to_thread(
                    self._oss_request_sync, "GET", object_key
                )
            else:
                obj = await self._obj_store.get(object_key)
                body = bytes(obj.data) if obj and obj.data else b""
        except Exception as exc:
            logger.warning(
                "Failed to fetch OCR image storage=%s object=%s: %s",
                storage,
                object_key,
                exc,
            )
            return RecognitionItem(
                index=index,
                filename=filename,
                status="error",
                error=f"OCR image fetch failed: {exc}",
            )

        if not body:
            return RecognitionItem(
                index=index,
                filename=filename,
                status="error",
                error="OCR image payload was empty",
            )

        async with self._semaphore:
            try:
                return await asyncio.to_thread(
                    self._recognizer.recognize,
                    body,
                    filename,
                    index,
                )
            except Exception as exc:
                logger.warning(
                    "Recognizer failed on object=%s filename=%s: %s",
                    object_key,
                    filename,
                    exc,
                )
                return RecognitionItem(
                    index=index,
                    filename=filename,
                    status="error",
                    error=str(exc),
                )

    async def _send_result_with_retry(
        self, payload: dict[str, object]
    ) -> bool:
        encoded = json.dumps(payload).encode("utf-8")
        for attempt in range(1, RESULT_SEND_ATTEMPTS + 1):
            try:
                reply = await self._nc.request(
                    OCR_RESULT_ITEM_SUBJECT,
                    encoded,
                    timeout=RESULT_SEND_TIMEOUT_SECONDS,
                )
                body = json.loads(reply.data.decode("utf-8"))
                if isinstance(body, dict) and body.get("ok") is True:
                    return True
                logger.warning(
                    "Unexpected OCR result ack payload (attempt %d): %s",
                    attempt,
                    body,
                )
            except Exception as exc:
                logger.warning(
                    "Failed sending OCR result (attempt %d/%d): %s",
                    attempt,
                    RESULT_SEND_ATTEMPTS,
                    exc,
                )
            if attempt < RESULT_SEND_ATTEMPTS:
                await asyncio.sleep(float(attempt))
        return False

    async def _delete_object_best_effort(
        self, object_key: str, *, storage: str = "nats"
    ) -> None:
        if storage == "oss":
            try:
                await asyncio.to_thread(
                    self._oss_request_sync, "DELETE", object_key
                )
            except Exception:
                pass
            return
        if self._obj_store is None:
            return
        try:
            await self._obj_store.delete(object_key)
        except Exception:
            pass

    async def _keep_in_progress(self, msg: Any) -> None:
        while True:
            await asyncio.sleep(IN_PROGRESS_INTERVAL_SECONDS)
            try:
                await msg.in_progress()
            except Exception:
                return

    async def _heartbeat_loop(self) -> None:
        interval = max(3, self._settings.nats_heartbeat_seconds)
        while not self._stop_event.is_set():
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=interval)
            except asyncio.TimeoutError:
                await self._publish_heartbeat()

    async def _publish_heartbeat(self) -> None:
        if self._nc is None:
            return
        try:
            await self._nc.publish(
                OCR_WORKER_HEARTBEAT_SUBJECT,
                self._heartbeat_bytes(),
            )
        except Exception as exc:
            logger.debug("Failed publishing OCR heartbeat: %s", exc)

    async def _handle_ping(self, msg: Any) -> None:
        if msg.reply:
            try:
                await msg.respond(self._heartbeat_bytes())
            except Exception as exc:
                logger.debug("Failed responding to OCR ping: %s", exc)

    def _heartbeat_bytes(self) -> bytes:
        return json.dumps(
            {
                "workerId": self._worker_id,
                "mode": self._settings.mode,
                "concurrency": self._settings.concurrency,
                "activeTasks": len(self._inflight_tasks),
                "timestamp": _utc_now_iso(),
            }
        ).encode("utf-8")

    async def _on_nats_error(self, exc: Exception) -> None:
        self._last_error = str(exc)
        logger.warning("NATS client error: %s", exc)

    async def _on_nats_disconnected(self) -> None:
        self._connected = False
        logger.warning("Disconnected from NATS")

    async def _on_nats_reconnected(self) -> None:
        self._connected = True
        self._last_error = None
        logger.info("Reconnected to NATS")
        await self._publish_heartbeat()

    async def _close_connection(self) -> None:
        self._connected = False
        nc = self._nc
        self._nc = None
        self._obj_store = None
        if nc is None:
            return
        try:
            await nc.drain()
        except Exception:
            try:
                await nc.close()
            except Exception:
                pass
