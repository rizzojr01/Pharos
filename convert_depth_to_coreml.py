"""
Export the Ultralytics YOLO26 metric-depth models to Core ML for the
Pharos depth-fused guidance feature (nano + small, both downloadable and
switchable in the app).

  * PharosDepthN.mlpackage  -- yolo26n-depth (6.4M params)
  * PharosDepthS.mlpackage  -- yolo26s-depth (13.2M params)

Usage:
    python -m pip install --upgrade ultralytics coremltools  # one-time
    python convert_depth_to_coreml.py                        # both sizes
    python convert_depth_to_coreml.py --size n               # nano only

Unlike the segmentation model, these are NOT bundled: the app downloads
them on demand (DepthEstimator.swift), so after exporting, upload each
.mlpackage directory file-by-file to the HuggingFace hosting repo (see
DepthEstimator.swift's repo constant). No zipping -- the app's
ModelDownloader mirrors the repo tree.

LICENSE: YOLO26 weights are AGPL-3.0. Fine for the current research
prototype; commercial distribution requires an Ultralytics Enterprise
license. Record any decision changes in the README.

VERIFICATION (the important part): the script runs a Core ML prediction
on a synthetic image and prints the output tensor's name, shape, and
value range. Two Swift constants in DepthEstimator.swift depend on the
verdict:
  - depth output identified by shape (single-channel 768x768)
  - whether values are already METERS (range ~0.02-150) or LOG-depth
    needing expf() in Swift (range ~-4..5)
Update DepthEstimator.swift if the printed verdict disagrees with it.

Both exports are fp16 (half=True): ~13 MB nano / ~27 MB small, and the
Apple Neural Engine runs fp16 natively.
"""

import argparse
import sys

import numpy as np

IMGSZ = 768
MODELS = {
    "n": ("yolo26n-depth.pt", "PharosDepthN"),
    "s": ("yolo26s-depth.pt", "PharosDepthS"),
    "m": ("yolo26m-depth.pt", "PharosDepthM"),
    "l": ("yolo26l-depth.pt", "PharosDepthL"),
}


def export_one(weights: str, out_name: str) -> None:
    from pathlib import Path
    import shutil

    from ultralytics import YOLO

    model = YOLO(weights)  # auto-downloads the .pt on first use
    print(f"== exporting {weights} -> {out_name}.mlpackage (imgsz={IMGSZ}, fp16)")
    exported = model.export(format="coreml", imgsz=IMGSZ, half=True, nms=False)

    dest = Path(__file__).parent / f"{out_name}.mlpackage"
    if dest.exists():
        shutil.rmtree(dest)
    shutil.move(str(exported), str(dest))
    print(f"   wrote {dest}")
    verify(dest)


def verify(mlpackage) -> None:
    """Predict on a synthetic gradient image; print output shape + range so
    the Swift-side constants (shape identification, meters-vs-log) can be
    pinned to observed reality rather than docs."""
    import coremltools as ct
    from PIL import Image

    # CPU_ONLY: the GPU (MPSGraph) prediction path asserts on some macOS /
    # Metal combinations ("MLIR pass manager failed"). CPU is bit-fine for
    # a shape/range check.
    m = ct.models.MLModel(str(mlpackage), compute_units=ct.ComputeUnit.CPU_ONLY)
    spec = m.get_spec()
    print("   inputs :", [(i.name, str(i.type).split("{")[0].strip()) for i in spec.description.input])
    print("   outputs:", [o.name for o in spec.description.output])

    rng = np.random.default_rng(0)
    img = Image.fromarray(
        (rng.uniform(0, 255, size=(IMGSZ, IMGSZ, 3))).astype(np.uint8)
    )
    input_name = spec.description.input[0].name
    try:
        out = m.predict({input_name: img})
    except Exception:
        # Multiarray input instead of image input: feed NCHW floats.
        arr = np.asarray(img, dtype=np.float32).transpose(2, 0, 1)[None] / 255.0
        out = m.predict({input_name: arr})

    for name, val in out.items():
        val = np.asarray(val)
        print(
            f"   output '{name}': shape={val.shape} "
            f"min={val.min():.4f} max={val.max():.4f} mean={val.mean():.4f}"
        )
        if val.min() >= 0 and val.max() <= 200:
            print("   -> verdict: values look like METERS (no expf needed)")
        elif val.min() < 0:
            print("   -> verdict: values look like LOG-depth (Swift must expf())")
        else:
            print("   -> verdict: UNCLEAR -- inspect manually before shipping")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--size", choices=list(MODELS), help="export one size only")
    args = ap.parse_args()
    sizes = [args.size] if args.size else list(MODELS)
    for s in sizes:
        weights, out_name = MODELS[s]
        export_one(weights, out_name)


if __name__ == "__main__":
    sys.exit(main())
