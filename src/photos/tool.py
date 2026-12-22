"""One photo in on stdin, one JPEG out on stdout. The request is a JSON argument (src/photo-tool.ts).

Runs as its own process so that a broken picture can only take this program down, not the app.
"""
import json
import os
import resource
import sys

GIB = 1 << 30
resource.setrlimit(resource.RLIMIT_AS, (2 * GIB, 2 * GIB))
resource.setrlimit(resource.RLIMIT_CPU, (60, 60))
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
# Python runs isolated (-I), so this folder has to be named for the import below
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import scanner  # noqa: E402  first: it sets OpenCV's picture limit
import cookbook  # noqa: E402
import cv2  # noqa: E402
import numpy as np  # noqa: E402

PICTURE_SIDE = 1000  # enough for the width of a phone, and small enough to keep hundreds
MIN_CUT = 40  # pixels: a smaller cut-out is a mistake, not a dish


class NoDish(Exception):
    """No photo of a dish stands out on the page."""


def encode(img: np.ndarray, max_bytes: int) -> bytes:
    """The best looking JPEG that fits."""
    while True:
        for quality in (88, 78, 65):
            data = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, quality])[1].tobytes()
            if len(data) <= max_bytes:
                return data
        img = cookbook.shrink(img, int(max(img.shape[:2]) * .8))


def turned(img: np.ndarray, turn: int) -> np.ndarray:
    return np.ascontiguousarray(np.rot90(img, -turn % 4))


def page(data: bytes, clean: bool, turn: int) -> np.ndarray:
    img = scanner._open(data)
    return turned(cookbook.readable(cookbook.cropped(img)) if clean else img, turn)


def dish(data: bytes, clean: bool, turn: int, box: list[float]) -> np.ndarray:
    """The part of the shown page inside box (shares of its width and height), in natural colours."""
    img = scanner._open(data)
    img = turned(cookbook.natural(cookbook.cropped(img) if clean else img), turn)
    h, w = img.shape[:2]
    left, top, right, bottom = (round(min(max(v, 0), 1) * s) for v, s in zip(box, (w, h, w, h), strict=True))
    if right - left < MIN_CUT or bottom - top < MIN_CUT:
        raise ValueError("That part of the photo is too small.")
    return cookbook.shrink(img[top:bottom, left:right], PICTURE_SIDE)


def find_dish(data: bytes, turn: int) -> np.ndarray:
    """The biggest photo printed on the page, in natural colours."""
    found = cookbook.dish_photo(cookbook.cropped(scanner._open(data)))
    if found is None:
        raise NoDish
    return cookbook.shrink(turned(found, turn), PICTURE_SIDE)


def picture(data: bytes) -> np.ndarray:
    """A picture from a website, redrawn small: what is stored is never the file the site sent."""
    if not (data.startswith((b"\xff\xd8", b"\x89PNG")) or (data[:4] == b"RIFF" and data[8:12] == b"WEBP")):
        raise ValueError("Not a JPEG, PNG or WebP picture.")
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None or min(img.shape[:2]) < MIN_CUT:
        raise ValueError("Could not open the picture.")
    return cookbook.shrink(img, PICTURE_SIDE)


def main() -> int:
    request = json.loads(sys.argv[1])
    data = sys.stdin.buffer.read()
    ops = {"page": page, "dish": dish, "findDish": find_dish, "picture": picture}
    try:
        img = ops[request["op"]](data, **request.get("with", {}))
        sys.stdout.buffer.write(encode(img, request["maxBytes"]))
    except NoDish:
        return 3
    except (ValueError, MemoryError, cv2.error) as error:
        print(str(error)[:300], file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
