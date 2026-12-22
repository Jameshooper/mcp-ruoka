"""Clean up a phone photo of a page the way a document scanner does.

Finds the sheet, straightens and crops to it, evens out the light and makes the paper white.
Everything runs on this machine.

Copied from Kela helper (github.com/Jameshooper/kela-helper, kelahelper/scanner.py, MIT). Keep the
two alike: a fix made there is worth copying here.
"""
from __future__ import annotations

import os
import struct
from io import BytesIO

MAX_PIXELS = 40_000_000
os.environ["OPENCV_IO_MAX_IMAGE_PIXELS"] = str(MAX_PIXELS)  # read when cv2 is imported

import cv2
import numpy as np

MAX_SIDE = 2600       # A4 at about 220 dpi: all the reader uses
FIND_SIDE = 900       # the sheet is looked for in a small copy
MIN_AREA = 0.15       # a sheet smaller than this share of the photo is something else
MIN_EDGE = 9          # how much the table must differ from the paper (Lab units)
EDGE = 0.005          # share of the width trimmed off each side
A4 = 2 ** 0.5
QUALITY = 88
BLACK, WHITE = 70, 228  # after evening out the light: darker is black, lighter is white


class TooLarge(ValueError):
    """A picture too big to read safely."""


def image_size(data: bytes) -> tuple[int, int] | None:
    """(width, height) from a PNG or JPEG header, without decoding the picture."""
    with BytesIO(data) as f:
        head = f.read(32)
        if head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:16] == b"IHDR":
            return struct.unpack(">II", head[16:24])
        if head[:2] != b"\xff\xd8":
            return None
        f.seek(2)
        while True:
            marker = f.read(2)
            if len(marker) < 2 or marker[0] != 0xFF:
                return None
            if marker[1] in (0xD8, 0x01) or 0xD0 <= marker[1] <= 0xD7:
                continue
            size = struct.unpack(">H", f.read(2))[0]
            if 0xC0 <= marker[1] <= 0xCF and marker[1] not in (0xC4, 0xC8, 0xCC):
                h, w = struct.unpack(">xHH", f.read(5))
                return w, h
            f.seek(size - 2, 1)


def _order(quad: np.ndarray) -> np.ndarray:
    """Corners clockwise from the top left one."""
    c = quad - quad.mean(axis=0)
    quad = quad[np.argsort(np.arctan2(c[:, 1], c[:, 0]))]
    return np.roll(quad, -int(np.argmin(quad.sum(axis=1))), axis=0).astype(np.float32)


def _sharpen(quad: np.ndarray, contour: np.ndarray) -> np.ndarray:
    """The outline's corners moved to where its straight edges really meet."""
    points = cv2.approxPolyDP(contour, 0, True).reshape(-1, 2).astype(np.float32)
    ends = np.roll(points, -1, axis=0)
    n = np.maximum(np.abs(ends - points).max(axis=1).astype(int), 1)
    points = np.concatenate([a + np.linspace(0, 1, k, endpoint=False)[:, None] * (b - a)
                             for a, b, k in zip(points, ends, n, strict=True)]).astype(np.float32)  # every pixel of it
    lines = []
    for a, b in zip(quad, np.roll(quad, -1, axis=0), strict=True):
        length = max(float(np.linalg.norm(b - a)), 1)
        d = (b - a) / length
        along, off = (points - a) @ d, np.abs((points - a) @ np.float32([-d[1], d[0]]))
        near = points[(along > .06 * length) & (along < .94 * length) & (off < max(6, .03 * length))]
        if len(near) < .3 * length:
            return quad
        vx, vy, x, y = cv2.fitLine(near, cv2.DIST_HUBER, 0, .01, .01).ravel()
        lines.append(np.cross([x, y, 1], [x + vx, y + vy, 1]))
    out = []
    for i, corner in enumerate(quad):  # corner i is where the edge before it meets the edge after it
        x, y, z = np.cross(lines[i - 1], lines[i])
        if abs(z) < 1e-6 or np.hypot(x / z - corner[0], y / z - corner[1]) > .06 * cv2.arcLength(quad, True) / 4:
            return quad
        out.append((x / z, y / z))
    return np.float32(out)


def _quad(contour: np.ndarray) -> np.ndarray | None:
    hull = cv2.convexHull(contour)
    around = cv2.arcLength(hull, True)
    for eps in (.015, .02, .03, .04, .06, .08):
        poly = cv2.approxPolyDP(hull, eps * around, True)
        if len(poly) == 4:
            quad = _order(poly.reshape(4, 2).astype(np.float32))
            sides = np.roll(quad, -1, axis=0) - quad
            sides /= np.maximum(np.linalg.norm(sides, axis=1, keepdims=True), 1)
            square = np.abs((sides * np.roll(sides, -1, axis=0)).sum(axis=1)).max() < .5  # every corner 60-120 degrees
            return _sharpen(quad, contour) if square and cv2.contourArea(quad) <= 1.15 * cv2.contourArea(hull) else None
        if len(poly) < 4:
            return None
    return None


def _is_sheet_edge(lab: np.ndarray, quad: np.ndarray) -> bool:
    """Whether the picture changes across the outline: a box printed on the form has paper on both sides."""
    h, w = lab.shape[:2]
    centre, step = quad.mean(axis=0), .015 * max(h, w)
    clear = 0
    for a, b in zip(quad, np.roll(quad, -1, axis=0), strict=True):
        along = b - a
        out = np.float32([along[1], -along[0]]) / max(float(np.linalg.norm(along)), 1)
        if np.dot(out, (a + b) / 2 - centre) < 0:
            out = -out
        points = a + np.linspace(.08, .92, 40)[:, None] * along
        outer, inner = points + out * step, points - out * step
        seen = (outer[:, 0] >= 0) & (outer[:, 0] < w) & (outer[:, 1] >= 0) & (outer[:, 1] < h)
        if seen.sum() < 20:
            continue  # this edge of the sheet is at or past the edge of the photo
        inner = np.clip(inner, 0, [w - 1, h - 1])
        diff = lab[outer[seen].astype(int)[:, 1], outer[seen].astype(int)[:, 0]] - lab[inner[seen].astype(int)[:, 1], inner[seen].astype(int)[:, 0]]
        if np.median(np.linalg.norm(diff, axis=1)) < MIN_EDGE:
            return False
        clear += 1
    return clear >= 2


def find_page(photo: np.ndarray) -> np.ndarray | None:
    """The sheet's four corners (clockwise from the top left), or None if no sheet stands out."""
    f = min(1.0, FIND_SIDE / max(photo.shape[:2]))
    small = cv2.resize(photo, None, fx=f, fy=f, interpolation=cv2.INTER_AREA)
    lab = cv2.cvtColor(cv2.medianBlur(small, 7), cv2.COLOR_BGR2LAB)
    light, h, w = lab[..., 0], *lab.shape[:2]
    colour = np.abs(lab[..., 1:].astype(np.int16) - 128).max(axis=2)
    paper = np.clip(light.astype(np.int16) - 2 * colour, 0, 255).astype(np.uint8)
    # light relative to its surroundings, for a sheet that is half in shadow
    local = cv2.divide(light, cv2.blur(light, (w // 2 | 1, h // 2 | 1)), scale=128)
    masks = [cv2.threshold(m, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)[1] for m in (light, paper, local)]
    for m in (light, paper):
        edges = cv2.Canny(m, 20, 60)
        masks.append(cv2.morphologyEx(cv2.dilate(edges, np.ones((3, 3), np.uint8)), cv2.MORPH_CLOSE, np.ones((9, 9), np.uint8)))
    best, area = None, MIN_AREA * h * w
    flab = lab.astype(np.float32)
    for m in masks:
        m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))
        for opened in (m, cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((15, 15), np.uint8))):
            for c in cv2.findContours(opened, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)[0]:
                if cv2.contourArea(cv2.convexHull(c)) <= area:
                    continue
                quad = _quad(c)
                if quad is not None and cv2.contourArea(quad) > area and _is_sheet_edge(flab, quad):
                    best, area = quad, cv2.contourArea(quad)
    return None if best is None else best / f


def straighten(photo: np.ndarray, corners: np.ndarray) -> np.ndarray:
    """Only the sheet, seen from straight above."""
    tl, tr, br, bl = corners
    w = max(np.linalg.norm(tr - tl), np.linalg.norm(br - bl))
    h = max(np.linalg.norm(bl - tl), np.linalg.norm(br - tr))
    if abs(h / w / A4 - 1) < .18:  # seen at an angle the proportions are a little off: a form is A4
        h = w * A4
    elif abs(w / h / A4 - 1) < .18:
        w = h * A4
    f = min(1.0, MAX_SIDE / max(w, h))
    w, h = max(1, round(w * f)), max(1, round(h * f))
    e = EDGE * w  # a hair inside the edge, so no line of table is left
    m = cv2.getPerspectiveTransform(corners.astype(np.float32), np.float32([(-e, -e), (w + e, -e), (w + e, h + e), (-e, h + e)]))
    return cv2.warpPerspective(photo, m, (w, h), flags=cv2.INTER_AREA, borderMode=cv2.BORDER_REPLICATE)


def whiten(img: np.ndarray) -> np.ndarray:
    """Even light, white paper and dark print. Ink keeps its colour."""
    h, w = img.shape[:2]
    small = cv2.resize(img, (max(1, w // 4), max(1, h // 4)), interpolation=cv2.INTER_AREA)
    shade = cv2.medianBlur(cv2.dilate(small, np.ones((9, 9), np.uint8)), 41)  # the paper without the print
    shade = np.maximum(shade, (.3 * np.percentile(shade, 95, axis=(0, 1))).astype(np.uint8))  # do not light up a dark table
    even = cv2.divide(img, cv2.resize(cv2.blur(shade, (15, 15)), (w, h), interpolation=cv2.INTER_LINEAR), scale=255)
    levels = np.clip((np.arange(256) - BLACK) * 255 / (WHITE - BLACK), 0, 255).astype(np.uint8)
    return cv2.LUT(even, levels)


def _open(data: bytes) -> np.ndarray:
    if not data.startswith((b"\xff\xd8", b"\x89PNG")):
        raise ValueError("Could not open the picture.")
    try:
        size = image_size(data)
        if size and size[0] * size[1] > MAX_PIXELS:
            raise TooLarge("This picture is too large. Please take it again with a smaller size (under 40 megapixels).")
        img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR) if size else None  # applies the EXIF turn
    except (cv2.error, OSError, struct.error, IndexError):
        img = None
    if img is None:
        raise ValueError("Could not open the picture.")
    return img


def clean(data: bytes, crop: bool = True, turn: int = 0) -> tuple[bytes, bool]:
    """(JPEG of the cleaned page, whether the sheet's edges were found). `turn` is quarter turns clockwise."""
    img = _open(data)
    corners = find_page(img) if crop else None
    if corners is not None:
        img = straighten(img, corners)
    elif max(img.shape[:2]) > MAX_SIDE:
        f = MAX_SIDE / max(img.shape[:2])
        img = cv2.resize(img, None, fx=f, fy=f, interpolation=cv2.INTER_AREA)
    img = np.ascontiguousarray(np.rot90(whiten(img), -turn % 4))
    return cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, QUALITY])[1].tobytes(), corners is not None
