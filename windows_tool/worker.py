#!/usr/bin/env python3
"""TideTrace Windows vision worker.

Fetches jobs from the TideTrace server over one SSE connection and computes
frozen DINOv2-small image embeddings with local ONNX Runtime. Original images
are sent only to this worker over the configured TideTrace server; no paid API
or cloud inference service is used.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import logging
import math
import os
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import urljoin

import numpy as np
import onnxruntime as ort
import requests
from PIL import Image, ImageOps


LOGGER = logging.getLogger("tidetrace-worker")
IMAGE_SIZE = 224
RESIZE_SHORT_EDGE = 256
IMAGENET_MEAN = np.asarray([0.485, 0.456, 0.406], dtype=np.float32)
IMAGENET_STD = np.asarray([0.229, 0.224, 0.225], dtype=np.float32)
DEFAULT_MAX_IMAGE_BYTES = 30 * 1024 * 1024
EXPECTED_MODEL_SHA256 = "6266c3cd72db6953cecdcbfeab9422a9f783d96f1a4e296ba70ffbac43b54a18"
EXPECTED_MODEL_BYTES = 88_513_997


class FatalWorkerError(RuntimeError):
    """An error that requires operator intervention instead of reconnecting."""


def configure_logging(verbose: bool = False) -> None:
    logging.basicConfig(
        level=logging.DEBUG if verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )


def load_config(path: Path) -> dict[str, Any]:
    if not path.exists():
        raise FatalWorkerError(
            f"Config file not found: {path}. Copy worker-config.json from the private server data/ directory."
        )
    try:
        config = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise FatalWorkerError(f"Cannot read config {path}: {exc}") from exc
    required = ["serverUrl", "token", "model"]
    missing = [key for key in required if not str(config.get(key, "")).strip()]
    if missing:
        raise FatalWorkerError(f"Config is missing required fields: {', '.join(missing)}")
    config["serverUrl"] = str(config["serverUrl"]).rstrip("/")
    config["model"] = str(config["model"]).strip()
    config["token"] = str(config["token"]).strip()
    config["modelPath"] = str(
        (path.parent / str(config.get("modelPath") or config.get("modelDir") or "models/dinov2-small.onnx"))
    )
    if str(config.get("modelDir")) == "./models" and not config.get("modelPath"):
        config["modelPath"] = str(path.parent / "models" / "dinov2-small.onnx")
    return config


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


class DinoV2OnnxEncoder:
    def __init__(self, model_path: Path, threads: int | None = None) -> None:
        if not model_path.exists():
            raise FatalWorkerError(
                f"Model not found: {model_path}. Run prepare_model.ps1 before starting the worker."
            )
        # Validate pinned bytes before handing the file to a native ONNX parser.
        self.model_sha256 = sha256_file(model_path)
        if model_path.name == "dinov2-small.onnx":
            actual_size = model_path.stat().st_size
            if actual_size != EXPECTED_MODEL_BYTES:
                raise FatalWorkerError(
                    "dinov2-small.onnx has an unexpected size "
                    f"(expected {EXPECTED_MODEL_BYTES}, got {actual_size})"
                )
            if self.model_sha256 != EXPECTED_MODEL_SHA256:
                raise FatalWorkerError(
                    "dinov2-small.onnx does not match the pinned model SHA-256 "
                    f"(expected {EXPECTED_MODEL_SHA256}, got {self.model_sha256})"
                )
        options = ort.SessionOptions()
        cpu_count = os.cpu_count() or 2
        options.intra_op_num_threads = max(1, int(threads or min(4, cpu_count)))
        options.inter_op_num_threads = 1
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.session = ort.InferenceSession(
            str(model_path),
            sess_options=options,
            providers=["CPUExecutionProvider"],
        )
        self.input = self.session.get_inputs()[0]
        self.outputs = self.session.get_outputs()
        self.input_name = self.input.name
        self.runtime = f"onnxruntime-{ort.__version__}"
        LOGGER.info("Model loaded: %s", model_path)
        LOGGER.info("Model SHA-256: %s | runtime=%s", self.model_sha256, self.runtime)
        LOGGER.info(
            "Input: %s %s | Outputs: %s",
            self.input.name,
            self.input.shape,
            ", ".join(f"{item.name} {item.shape}" for item in self.outputs),
        )

    @staticmethod
    def _rectify_cell(image: Image.Image, region: dict[str, Any]) -> Image.Image:
        if region.get("type") != "rectified_grid_cell":
            raise ValueError("Unsupported job input region type")
        corners = region.get("corners")
        rectified = region.get("rectified")
        cell_rect = region.get("cellRect")
        if not isinstance(corners, list) or len(corners) != 4:
            raise ValueError("Grid job requires four normalized corners")
        width, height = image.size
        coordinates = []
        for point in corners:
            x = float(point.get("x", -1))
            y = float(point.get("y", -1))
            if not (0 <= x <= 1 and 0 <= y <= 1):
                raise ValueError("Grid corner is outside the normalized source image")
            coordinates.append((x * (width - 1), y * (height - 1)))
        rectified_width = max(300, min(4096, int(rectified.get("width", 0))))
        rectified_height = max(300, min(4096, int(rectified.get("height", 0))))
        if abs(rectified_width - rectified_height) > 2:
            raise ValueError("Rectified grid field must be square")
        if not isinstance(cell_rect, list) or len(cell_rect) != 4:
            raise ValueError("Grid job requires a normalized cell rectangle")
        # PIL's QUAD order is upper-left, lower-left, lower-right, upper-right.
        tl, tr, br, bl = coordinates
        canonical = image.transform(
            (rectified_width, rectified_height),
            Image.Transform.QUAD,
            (tl[0], tl[1], bl[0], bl[1], br[0], br[1], tr[0], tr[1]),
            resample=Image.Resampling.BICUBIC,
        )
        x, y, rect_width, rect_height = [float(value) for value in cell_rect]
        if min(x, y, rect_width, rect_height) < 0 or x + rect_width > 1.001 or y + rect_height > 1.001:
            raise ValueError("Grid cell rectangle is outside the rectified field")
        box = (
            max(0, int(round(x * (rectified_width - 1)))),
            max(0, int(round(y * (rectified_height - 1)))),
            min(rectified_width, int(round((x + rect_width) * rectified_width))),
            min(rectified_height, int(round((y + rect_height) * rectified_height))),
        )
        if box[2] - box[0] < 64 or box[3] - box[1] < 64:
            raise ValueError("Rectified grid cell is too small for inference")
        return canonical.crop(box)

    @staticmethod
    def preprocess(image_bytes: bytes, region: dict[str, Any] | None = None) -> np.ndarray:
        try:
            image = Image.open(io.BytesIO(image_bytes))
            image = ImageOps.exif_transpose(image).convert("RGB")
        except Exception as exc:
            raise ValueError(f"Image cannot be decoded: {exc}") from exc

        width, height = image.size
        if width < 1 or height < 1:
            raise ValueError("Image has invalid dimensions")
        if region:
            image = DinoV2OnnxEncoder._rectify_cell(image, region)
            width, height = image.size
        scale = RESIZE_SHORT_EDGE / min(width, height)
        resized_width = max(RESIZE_SHORT_EDGE, int(round(width * scale)))
        resized_height = max(RESIZE_SHORT_EDGE, int(round(height * scale)))
        image = image.resize((resized_width, resized_height), Image.Resampling.LANCZOS)
        left = max(0, (resized_width - IMAGE_SIZE) // 2)
        top = max(0, (resized_height - IMAGE_SIZE) // 2)
        image = image.crop((left, top, left + IMAGE_SIZE, top + IMAGE_SIZE))

        array = np.asarray(image, dtype=np.float32) / 255.0
        array = (array - IMAGENET_MEAN) / IMAGENET_STD
        array = np.transpose(array, (2, 0, 1))
        return np.expand_dims(array, axis=0).astype(np.float32, copy=False)

    def encode(self, image_bytes: bytes, region: dict[str, Any] | None = None) -> np.ndarray:
        tensor = self.preprocess(image_bytes, region)
        outputs = self.session.run(None, {self.input_name: tensor})
        vector = self._select_embedding(outputs)
        norm = float(np.linalg.norm(vector))
        if not math.isfinite(norm) or norm < 1e-12:
            raise ValueError("Model returned a zero or non-finite embedding")
        return (vector / norm).astype(np.float32, copy=False)

    def _select_embedding(self, outputs: list[np.ndarray]) -> np.ndarray:
        named = list(zip([item.name for item in self.outputs], outputs))

        # Prefer an explicit pooled output when a model export provides one.
        for name, value in named:
            array = np.asarray(value)
            if "pooler" in name.lower() and array.ndim == 2:
                return array[0].astype(np.float32, copy=False)

        # DINOv2's standard sequence representation starts with the CLS token.
        for preferred in ("last_hidden_state", "sentence_embedding"):
            for name, value in named:
                if preferred not in name.lower():
                    continue
                array = np.asarray(value)
                if array.ndim == 3:
                    return array[0, 0].astype(np.float32, copy=False)
                if array.ndim == 2:
                    return array[0].astype(np.float32, copy=False)

        for _, value in named:
            array = np.asarray(value)
            if array.ndim == 3:
                return array[0, 0].astype(np.float32, copy=False)
            if array.ndim == 2 and array.shape[-1] >= 64:
                return array[0].astype(np.float32, copy=False)
        raise ValueError(
            "Model output shape is not a supported embedding. Run --check and report the printed output shapes."
        )


def auth_headers(token: str, json_body: bool = False) -> dict[str, str]:
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    if json_body:
        headers["Content-Type"] = "application/json"
    return headers


def health_check(config: dict[str, Any]) -> dict[str, Any]:
    response = requests.get(
        f"{config['serverUrl']}/api/health",
        headers={"Accept": "application/json"},
        timeout=15,
    )
    response.raise_for_status()
    health = response.json()
    if health.get("activeModel") != config["model"]:
        raise FatalWorkerError(
            f"Configured model {config['model']!r} does not match server activeModel "
            f"{health.get('activeModel')!r}"
        )
    return health


def download_job_image(config: dict[str, Any], image_url: str) -> bytes:
    absolute = urljoin(f"{config['serverUrl']}/", image_url.lstrip("/"))
    response = requests.get(
        absolute,
        headers={"Authorization": f"Bearer {config['token']}"},
        timeout=(10, 60),
    )
    if response.status_code in (401, 403):
        raise FatalWorkerError("Server rejected the worker token while downloading a job image")
    response.raise_for_status()
    body = response.content
    if len(body) > DEFAULT_MAX_IMAGE_BYTES:
        raise ValueError("Job image exceeds 30 MiB safety limit")
    if not body:
        raise ValueError("Job image is empty")
    return body


def post_result(
    config: dict[str, Any],
    job_id: str,
    *,
    vector: np.ndarray | None = None,
    error: str | None = None,
    evidence: dict[str, Any] | None = None,
) -> None:
    url = f"{config['serverUrl']}/api/worker/jobs/{job_id}/result"
    if error:
        payload: dict[str, Any] = {"error": error[:500]}
    else:
        if vector is None:
            raise ValueError("Result requires a vector or an error")
        payload = {
            "model": config["model"],
            "dimension": int(vector.shape[0]),
            "vector": [round(float(value), 7) for value in vector],
            "evidence": evidence,
        }
    response = requests.post(
        url,
        headers=auth_headers(config["token"], json_body=True),
        data=json.dumps(payload, separators=(",", ":")),
        timeout=(10, 60),
    )
    if response.status_code in (401, 403):
        raise FatalWorkerError("Server rejected the worker token while posting a result")
    response.raise_for_status()
    body = response.json()
    LOGGER.info(
        "Job %s completed%s",
        job_id,
        " (idempotent duplicate acknowledged)" if body.get("duplicate") else "",
    )


def process_job(config: dict[str, Any], encoder: DinoV2OnnxEncoder, job: dict[str, Any]) -> None:
    job_id = str(job.get("id", ""))
    if not job_id:
        LOGGER.warning("Ignoring SSE job without id")
        return
    if job.get("model") != config["model"]:
        message = f"Model mismatch: job expects {job.get('model')}, worker has {config['model']}"
        LOGGER.error("%s (%s)", message, job_id)
        post_result(config, job_id, error=message)
        return
    started = time.perf_counter()
    try:
        image_bytes = download_job_image(config, str(job.get("imageUrl") or ""))
        image_sha256 = hashlib.sha256(image_bytes).hexdigest()
        inference_started = time.perf_counter()
        vector = encoder.encode(image_bytes, job.get("input"))
        inference_ms = (time.perf_counter() - inference_started) * 1000
        evidence = {
            "kind": "onnxruntime_real_image_inference",
            "runtime": encoder.runtime,
            "modelSha256": encoder.model_sha256,
            "imageSha256": image_sha256,
            "inferenceMs": round(inference_ms, 2),
            "regionApplied": job.get("input") is not None,
        }
        post_result(config, job_id, vector=vector, evidence=evidence)
        elapsed = time.perf_counter() - started
        LOGGER.info(
            "Job %s kind=%s dim=%d elapsed=%.2fs image_sha256=%s region=%s",
            job_id, job.get("kind"), len(vector), elapsed, image_sha256,
            job.get("input", {}).get("type") if job.get("input") else "full_image",
        )
    except FatalWorkerError:
        raise
    except Exception as exc:
        LOGGER.exception("Job %s failed", job_id)
        try:
            post_result(config, job_id, error=f"{type(exc).__name__}: {exc}")
        except FatalWorkerError:
            raise
        except Exception:
            LOGGER.exception("Could not report failure for job %s", job_id)


def listen(config: dict[str, Any], encoder: DinoV2OnnxEncoder, reconnect: bool = True) -> None:
    events_url = f"{config['serverUrl']}/api/worker/events"
    backoff = 2.0
    while True:
        event_name = "message"
        data_lines: list[str] = []
        try:
            LOGGER.info("Connecting SSE: %s", events_url)
            with requests.get(
                events_url,
                headers={
                    "Authorization": f"Bearer {config['token']}",
                    "Accept": "text/event-stream",
                },
                stream=True,
                timeout=(10, 75),
            ) as response:
                if response.status_code in (401, 403):
                    raise FatalWorkerError("Server rejected worker token; check or rotate worker-config.json")
                response.raise_for_status()
                LOGGER.info("Connected; waiting for single-stream job events")
                backoff = 2.0
                for raw_line in response.iter_lines(chunk_size=1, decode_unicode=True):
                    if raw_line is None:
                        continue
                    line = raw_line.strip("\r")
                    if not line:
                        if event_name == "job" and data_lines:
                            try:
                                job = json.loads("\n".join(data_lines))
                                process_job(config, encoder, job)
                            except json.JSONDecodeError:
                                LOGGER.error("Malformed job event ignored")
                            except FatalWorkerError:
                                raise
                            except Exception:
                                LOGGER.exception("Unhandled error while processing job event")
                        event_name = "message"
                        data_lines = []
                        continue
                    if line.startswith(":"):
                        continue
                    if line.startswith("event:"):
                        event_name = line[6:].strip()
                    elif line.startswith("data:"):
                        data_lines.append(line[5:].lstrip())
            LOGGER.warning("SSE stream ended")
        except KeyboardInterrupt:
            LOGGER.info("Stopping by operator")
            return
        except FatalWorkerError:
            raise
        except requests.RequestException as exc:
            LOGGER.warning("SSE connection issue: %s", exc)
        if not reconnect:
            return
        LOGGER.info("Reconnecting in %.0fs", backoff)
        try:
            time.sleep(backoff)
        except KeyboardInterrupt:
            LOGGER.info("Stopping by operator")
            return
        backoff = min(30.0, backoff * 1.7)


def check_model(config: dict[str, Any], encoder: DinoV2OnnxEncoder) -> None:
    health = health_check(config)
    probe = np.zeros((IMAGE_SIZE, IMAGE_SIZE, 3), dtype=np.uint8)
    buffer = io.BytesIO()
    Image.fromarray(probe, mode="RGB").save(buffer, format="PNG")
    vector = encoder.encode(buffer.getvalue())
    if vector.ndim != 1 or vector.shape[0] < 64 or not np.all(np.isfinite(vector)):
        raise FatalWorkerError(f"Unexpected embedding shape/values: {vector.shape}")
    print("TideTrace worker check passed")
    print(f"Server: {config['serverUrl']} | version={health.get('version')} | activeModel={health.get('activeModel')}")
    print(f"Model path: {config['modelPath']}")
    print(f"Model SHA-256: {sha256_file(Path(config['modelPath']))}")
    print(f"Input: {encoder.input.name} {encoder.input.shape}")
    print("Outputs: " + ", ".join(f"{item.name} {item.shape}" for item in encoder.outputs))
    print(f"Test-tensor embedding: dim={vector.shape[0]} norm={float(np.linalg.norm(vector)):.6f}")
    print("Note: the zero test tensor checks graph I/O only; it is not a visual accuracy test.")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="TideTrace local DINOv2 ONNX vision worker")
    parser.add_argument(
        "--config",
        default=str(Path(__file__).with_name("worker-config.json")),
        help="Path to private worker-config.json",
    )
    parser.add_argument("--check", action="store_true", help="Validate server/model I/O, then exit")
    parser.add_argument("--no-reconnect", action="store_true", help="Exit when the SSE stream ends")
    parser.add_argument("--threads", type=int, default=None, help="ONNX Runtime intra-op CPU threads")
    parser.add_argument("--verbose", action="store_true")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    configure_logging(args.verbose)
    try:
        config = load_config(Path(args.config).resolve())
        encoder = DinoV2OnnxEncoder(Path(config["modelPath"]).resolve(), args.threads)
        if args.check:
            check_model(config, encoder)
            return 0
        health = health_check(config)
        LOGGER.info(
            "Server OK: version=%s activeModel=%s connectedWorkers=%s",
            health.get("version"),
            health.get("activeModel"),
            health.get("workerConnections"),
        )
        listen(config, encoder, reconnect=not args.no_reconnect)
        return 0
    except FatalWorkerError as exc:
        LOGGER.error("%s", exc)
        return 2
    except requests.RequestException as exc:
        LOGGER.error("Network error: %s", exc)
        return 3
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
