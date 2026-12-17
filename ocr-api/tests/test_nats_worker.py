from __future__ import annotations

import asyncio
import json
import unittest
from types import SimpleNamespace

from app.config import Settings
from app.nats_worker import (
    OCR_RESULT_ITEM_SUBJECT,
    OcrNatsWorker,
)
from app.recognizer import FakeRecognizer


class FailingRecognizer(FakeRecognizer):
    def recognize(self, image_bytes: bytes, filename: str, index: int):
        raise RuntimeError("gpu boom")


class FakeMsg:
    def __init__(self, payload: dict[str, object], reply: str = "") -> None:
        self.data = json.dumps(payload).encode("utf-8")
        self.reply = reply
        self.acked = False
        self.naked_delay: float | None = None
        self.termed = False
        self.responded: bytes | None = None

    async def ack(self) -> None:
        self.acked = True

    async def nak(self, delay: float | None = None) -> None:
        self.naked_delay = delay

    async def term(self) -> None:
        self.termed = True

    async def in_progress(self) -> None:
        return None

    async def respond(self, data: bytes) -> None:
        self.responded = data


class FakeObjectStore:
    def __init__(self, blobs: dict[str, bytes]) -> None:
        self.blobs = dict(blobs)
        self.deleted: list[str] = []

    async def get(self, name: str):
        if name not in self.blobs:
            raise KeyError(f"missing {name}")
        return SimpleNamespace(data=self.blobs[name])

    async def delete(self, name: str) -> None:
        self.deleted.append(name)
        self.blobs.pop(name, None)


class FakeNatsClient:
    def __init__(self, reply_payload: dict[str, object] | Exception) -> None:
        self.reply_payload = reply_payload
        self.requests: list[tuple[str, dict[str, object]]] = []

    async def request(
        self, subject: str, payload: bytes, timeout: float = 10.0
    ):
        self.requests.append((subject, json.loads(payload.decode("utf-8"))))
        if isinstance(self.reply_payload, Exception):
            raise self.reply_payload
        return SimpleNamespace(
            data=json.dumps(self.reply_payload).encode("utf-8")
        )


class OcrNatsWorkerTest(unittest.IsolatedAsyncioTestCase):
    def _build_worker(
        self,
        *,
        blobs: dict[str, bytes],
        reply_payload: dict[str, object] | Exception,
        recognizer=None,
    ) -> tuple[OcrNatsWorker, FakeNatsClient, FakeObjectStore]:
        settings = Settings(
            mode="fake",
            nats_url="tls://nats.example:4222",
            worker_id="ocr-worker-test",
            concurrency=2,
        )
        worker = OcrNatsWorker(
            settings,
            recognizer or FakeRecognizer(),
            asyncio.Semaphore(2),
        )
        nc = FakeNatsClient(reply_payload)
        obj_store = FakeObjectStore(blobs)
        worker._nc = nc
        worker._obj_store = obj_store
        return worker, nc, obj_store

    async def test_process_message_acks_and_cleans_up_after_backend_ok(
        self,
    ) -> None:
        worker, nc, obj_store = self._build_worker(
            blobs={"ocr/job-1/0": b"jpeg-bytes"},
            reply_payload={"ok": True},
        )
        msg = FakeMsg(
            {
                "jobId": "job-1",
                "index": 0,
                "totalImages": 1,
                "filename": "metatron.jpg",
                "objectKey": "ocr/job-1/0",
            }
        )

        await worker.process_message(msg)

        self.assertTrue(msg.acked)
        self.assertIsNone(msg.naked_delay)
        self.assertEqual(obj_store.deleted, ["ocr/job-1/0"])
        self.assertEqual(len(nc.requests), 1)
        subject, payload = nc.requests[0]
        self.assertEqual(subject, OCR_RESULT_ITEM_SUBJECT)
        self.assertEqual(payload["jobId"], "job-1")
        self.assertEqual(payload["workerId"], "ocr-worker-test")
        self.assertEqual(payload["item"]["status"], "ok")
        self.assertEqual(
            payload["item"]["candidates"][0]["title"], "METATRON"
        )

    async def test_process_message_naks_when_backend_fails(self) -> None:
        worker, nc, obj_store = self._build_worker(
            blobs={"ocr/job-2/0": b"jpeg-bytes"},
            reply_payload=RuntimeError("no responders"),
        )
        msg = FakeMsg(
            {
                "jobId": "job-2",
                "index": 0,
                "totalImages": 1,
                "filename": "metatron.jpg",
                "objectKey": "ocr/job-2/0",
            }
        )

        await worker.process_message(msg)

        self.assertFalse(msg.acked)
        self.assertEqual(msg.naked_delay, 3)
        self.assertEqual(obj_store.deleted, [])
        self.assertEqual(len(nc.requests), 3)

    async def test_recognizer_error_returns_error_item_and_acks(self) -> None:
        worker, nc, obj_store = self._build_worker(
            blobs={"ocr/job-3/0": b"corrupt"},
            reply_payload={"ok": True},
            recognizer=FailingRecognizer(),
        )
        msg = FakeMsg(
            {
                "jobId": "job-3",
                "index": 0,
                "totalImages": 1,
                "filename": "broken.jpg",
                "objectKey": "ocr/job-3/0",
            }
        )

        await worker.process_message(msg)

        self.assertTrue(msg.acked)
        self.assertEqual(obj_store.deleted, ["ocr/job-3/0"])
        _, payload = nc.requests[0]
        self.assertEqual(payload["item"]["status"], "error")
        self.assertIn("gpu boom", payload["item"]["error"])

    async def test_missing_object_reports_error_item_and_acks(self) -> None:
        worker, nc, _ = self._build_worker(
            blobs={},
            reply_payload={"ok": True},
        )
        msg = FakeMsg(
            {
                "jobId": "job-4",
                "index": 0,
                "totalImages": 1,
                "filename": "expired.jpg",
                "objectKey": "ocr/job-4/0",
            }
        )

        await worker.process_message(msg)

        self.assertTrue(msg.acked)
        _, payload = nc.requests[0]
        self.assertEqual(payload["item"]["status"], "error")

    async def test_ping_handler_replies_with_worker_heartbeat(self) -> None:
        worker, _, _ = self._build_worker(blobs={}, reply_payload={"ok": True})
        msg = FakeMsg({}, reply="_INBOX.1")

        await worker._handle_ping(msg)

        self.assertIsNotNone(msg.responded)
        body = json.loads(msg.responded.decode("utf-8"))
        self.assertEqual(body["workerId"], "ocr-worker-test")
        self.assertEqual(body["mode"], "fake")


if __name__ == "__main__":
    unittest.main()
