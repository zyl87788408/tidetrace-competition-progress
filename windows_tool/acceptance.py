#!/usr/bin/env python3
"""Create evidence that the real ONNX model processed real image files.

This tool intentionally has no option for accepting an embedding supplied by a
caller. Every reported vector is produced in-process from image bytes by the
pinned ONNX model and ONNX Runtime.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import math
import platform
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps

from worker import DinoV2OnnxEncoder, EXPECTED_MODEL_SHA256, sha256_file


IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"}


def image_files(inputs: list[str]) -> list[Path]:
    files: list[Path] = []
    for raw in inputs:
        path = Path(raw).resolve()
        if path.is_dir():
            files.extend(sorted(item for item in path.rglob("*") if item.suffix.lower() in IMAGE_SUFFIXES))
        elif path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES:
            files.append(path)
        else:
            raise ValueError(f"Not an image file or directory: {path}")
    unique = list(dict.fromkeys(files))
    if not unique:
        raise ValueError("No supported real image files were provided")
    return unique


def cosine(left: np.ndarray, right: np.ndarray) -> float:
    denominator = float(np.linalg.norm(left) * np.linalg.norm(right))
    return float(np.dot(left, right) / denominator) if denominator > 0 else float("nan")


def run(args: argparse.Namespace) -> dict[str, Any]:
    model_path = Path(args.model).resolve()
    if not model_path.is_file():
        raise ValueError(f"Model not found: {model_path}")
    model_sha = sha256_file(model_path)
    if model_path.name == "dinov2-small.onnx" and model_sha != EXPECTED_MODEL_SHA256:
        raise ValueError(f"Pinned model SHA-256 mismatch: expected {EXPECTED_MODEL_SHA256}, got {model_sha}")
    region = None
    if args.region_json:
        region = json.loads(Path(args.region_json).read_text(encoding="utf-8"))
        if region.get("type") != "rectified_grid_cell":
            raise ValueError("Region JSON must describe type=rectified_grid_cell")

    encoder = DinoV2OnnxEncoder(model_path, args.threads)
    results: list[dict[str, Any]] = []
    vectors: list[np.ndarray] = []
    for path in image_files(args.images):
        raw = path.read_bytes()
        image_sha = hashlib.sha256(raw).hexdigest()
        with Image.open(path) as source:
            oriented = ImageOps.exif_transpose(source)
            width, height = oriented.size
        started = time.perf_counter()
        vector = encoder.encode(raw, region)
        elapsed_ms = (time.perf_counter() - started) * 1000
        norm = float(np.linalg.norm(vector))
        finite = bool(np.all(np.isfinite(vector)))
        passed = bool(
            vector.ndim == 1
            and 64 <= vector.shape[0] <= 8192
            and math.isfinite(norm)
            and abs(norm - 1.0) <= 0.01
            and finite
        )
        vectors.append(vector)
        results.append({
            "path": str(path),
            "sha256": image_sha,
            "bytes": len(raw),
            "width": width,
            "height": height,
            "outputDimension": int(vector.shape[0]),
            "outputNorm": round(norm, 8),
            "allFinite": finite,
            "inferenceMs": round(elapsed_ms, 2),
            "regionApplied": region is not None,
            "passed": passed,
        })

    pairs = []
    for left in range(len(vectors)):
        for right in range(left + 1, len(vectors)):
            pairs.append({
                "left": results[left]["path"],
                "right": results[right]["path"],
                "cosineSimilarity": round(cosine(vectors[left], vectors[right]), 8),
                "disclaimer": "Cosine similarity ranks visual candidates; it is not identification accuracy.",
            })

    report = {
        "schemaVersion": "tidetrace-real-inference-v1",
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "evidenceKind": "real_image_onnxruntime_inference",
        "noCallerSuppliedVectors": True,
        "model": {
            "path": str(model_path),
            "bytes": model_path.stat().st_size,
            "sha256": model_sha,
            "expectedSha256": EXPECTED_MODEL_SHA256,
            "matchesPinnedModel": model_sha == EXPECTED_MODEL_SHA256,
            "inputName": encoder.input.name,
            "inputShape": encoder.input.shape,
            "outputs": [{"name": item.name, "shape": item.shape} for item in encoder.outputs],
        },
        "runtime": {
            "onnxruntime": ort.__version__,
            "python": platform.python_version(),
            "platform": platform.platform(),
            "provider": "CPUExecutionProvider",
        },
        "preprocessing": {
            "exifTransposed": True,
            "color": "RGB",
            "resizeShortEdge": 256,
            "centerCrop": 224,
            "normalization": "ImageNet mean/std",
            "region": region,
        },
        "images": results,
        "pairwiseSimilarity": pairs,
        "passed": bool(results) and all(item["passed"] for item in results),
        "scopeNote": "This proves real model execution on the named image bytes. It does not prove recognition accuracy or blind-test acceptance.",
    }
    return report


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run TideTrace real-image ONNX inference acceptance")
    parser.add_argument("--model", default=str(Path(__file__).with_name("models") / "dinov2-small.onnx"))
    parser.add_argument("--images", nargs="+", required=True, help="Real image files and/or directories")
    parser.add_argument("--region-json", help="Optional rectified_grid_cell JSON copied from a job event")
    parser.add_argument("--output", required=True, help="JSON evidence output path")
    parser.add_argument("--threads", type=int, default=None)
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        report = run(args)
        output = Path(args.output).resolve()
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"TideTrace real inference evidence written: {output}")
        print(f"Images: {len(report['images'])} | passed={report['passed']}")
        print(f"Model SHA-256: {report['model']['sha256']}")
        print(f"Runtime: onnxruntime-{report['runtime']['onnxruntime']}")
        return 0 if report["passed"] else 1
    except Exception as exc:
        print(f"TideTrace real inference acceptance failed: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
