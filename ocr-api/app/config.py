from __future__ import annotations

import os
import socket
from dataclasses import dataclass
from pathlib import Path


DEFAULT_PIPELINE_ROOT = str(Path(__file__).resolve().parents[1] / "pipeline")


def _positive_int(name: str, default: int) -> int:
    try:
        value = int(os.getenv(name, str(default)))
    except ValueError:
        return default
    return value if value > 0 else default


def _boolean(name: str, default: bool) -> bool:
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Settings:
    mode: str = "fake"
    token: str = ""
    max_files: int = 20
    max_file_bytes: int = 8 * 1024 * 1024
    concurrency: int = 2
    pipeline_root: str = DEFAULT_PIPELINE_ROOT
    device: str = "cuda"
    catalog_enabled: bool = False
    catalog_root: str = ""
    catalog_url: str = (
        "https://maimai.diving-fish.com/api/maimaidxprober/music_data"
    )
    catalog_refresh_seconds: int = 60 * 60
    catalog_refresh_timeout_seconds: int = 55 * 60
    catalog_initial_delay_seconds: int = 10
    catalog_cover_workers: int = 6
    catalog_build_device: str = "cpu"
    nats_url: str = ""
    nats_token: str = ""
    nats_tls_enabled: bool = False
    nats_tls_servername: str = ""
    worker_id: str = ""
    nats_heartbeat_seconds: int = 10
    nats_ack_wait_seconds: int = 120
    oss_bucket: str = ""
    oss_endpoint: str = "oss-cn-shanghai.aliyuncs.com"
    oss_access_key_id: str = ""
    oss_access_key_secret: str = ""

    @classmethod
    def from_env(cls) -> "Settings":
        mode = os.getenv("OCR_MODE", "fake").strip().lower()
        if mode not in {"fake", "real"}:
            raise ValueError("OCR_MODE must be fake or real")
        pipeline_root = os.getenv(
            "OCR_PIPELINE_ROOT", DEFAULT_PIPELINE_ROOT
        ).strip()
        catalog_root = os.getenv("OCR_CATALOG_ROOT", "").strip()
        nats_url = os.getenv("NATS_URL", "").strip()
        default_worker_id = f"ocr-worker-{socket.gethostname()}"
        return cls(
            mode=mode,
            token=os.getenv("OCR_API_TOKEN", "").strip(),
            max_files=_positive_int("OCR_MAX_FILES", 20),
            max_file_bytes=_positive_int(
                "OCR_MAX_FILE_BYTES", 8 * 1024 * 1024
            ),
            concurrency=_positive_int("OCR_CONCURRENCY", 2),
            pipeline_root=pipeline_root,
            device=os.getenv("OCR_DEVICE", "cuda").strip(),
            catalog_enabled=_boolean("OCR_CATALOG_ENABLED", mode == "real"),
            catalog_root=catalog_root
            or str(Path(pipeline_root) / "runtime" / "catalog"),
            catalog_url=os.getenv(
                "OCR_CATALOG_URL",
                "https://maimai.diving-fish.com/api/maimaidxprober/music_data",
            ).strip(),
            catalog_refresh_seconds=_positive_int(
                "OCR_CATALOG_REFRESH_SECONDS", 60 * 60
            ),
            catalog_refresh_timeout_seconds=_positive_int(
                "OCR_CATALOG_REFRESH_TIMEOUT_SECONDS", 55 * 60
            ),
            catalog_initial_delay_seconds=_positive_int(
                "OCR_CATALOG_INITIAL_DELAY_SECONDS", 10
            ),
            catalog_cover_workers=_positive_int(
                "OCR_CATALOG_COVER_WORKERS", 6
            ),
            catalog_build_device=os.getenv(
                "OCR_CATALOG_BUILD_DEVICE", "cpu"
            ).strip(),
            nats_url=nats_url,
            nats_token=os.getenv("NATS_TOKEN", "").strip(),
            nats_tls_enabled=_boolean(
                "NATS_TLS_ENABLED", nats_url.lower().startswith("tls://")
            ),
            nats_tls_servername=os.getenv("NATS_TLS_SERVERNAME", "").strip(),
            worker_id=os.getenv("OCR_WORKER_ID", "").strip()
            or default_worker_id,
            nats_heartbeat_seconds=_positive_int(
                "OCR_NATS_HEARTBEAT_SECONDS", 10
            ),
            nats_ack_wait_seconds=_positive_int(
                "OCR_NATS_ACK_WAIT_SECONDS", 120
            ),
            oss_bucket=os.getenv("OSS_BUCKET", "").strip(),
            oss_endpoint=os.getenv(
                "OSS_ENDPOINT", "oss-cn-shanghai.aliyuncs.com"
            )
            .strip()
            .removeprefix("https://")
            .removeprefix("http://")
            .rstrip("/"),
            oss_access_key_id=os.getenv("OSS_ACCESS_KEY_ID", "").strip(),
            oss_access_key_secret=os.getenv(
                "OSS_ACCESS_KEY_SECRET", ""
            ).strip(),
        )
