"""What a cookbook page needs beyond the scanner, which was made for forms: a page is print and photos.

The print is made easy to read. Photos on the page keep natural colours, because whitening burns them
out, and the biggest one can be cut out as the recipe's picture.
"""
from __future__ import annotations

import cv2
import numpy as np

import scanner

MIN_PAGE = .45  # a sheet smaller than this share of the photo may be half of the page: its text without its picture
PRINT_SIDE = 1800  # print is looked for in a copy this big: small type is still readable in it
PRINT_CONTRAST = 40  # how much print must differ from the paper (of 255)
MIN_LETTERS = 25  # fewer letter-like marks than this outside the page are crumbs and patterns
MAX_LOST = .08  # nor may more than this share of all of them be cut away

WORK_SIDE = 900  # photos on the page are looked for in a copy this big
FEW_LETTERS = 30  # with fewer the photo is of food, not of a page
EVEN = 10  # how much the paper may differ from an even slope of light (of 255)
PAPER_WHITE = 242  # how light the paper is in a photo with natural colours
MAX_GAIN = 2.6  # a very dark photo stays a little dark rather than turn grainy
OFF_PAPER = 26  # how much a photo on the page differs from the paper (Lab units)
MIN_PHOTO = .03  # share of the page: smaller things are drawings and page numbers
MIN_DISH = .06  # share of the page for the recipe's picture
VARIED = 24  # how much the colours in a photo vary; a tinted box is even (Lab units)


def marks(img: np.ndarray) -> np.ndarray:
    """The middles of everything about the size and shape of a letter, dark on light or light on dark."""
    grey = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    size = max(9, max(grey.shape) // 60)
    kernel = np.ones((size, size), np.uint8)
    found = []
    for op in (cv2.MORPH_BLACKHAT, cv2.MORPH_TOPHAT):
        strokes = (cv2.morphologyEx(grey, op, kernel) > PRINT_CONTRAST).astype(np.uint8)
        _, _, stats, middles = cv2.connectedComponentsWithStats(strokes)
        w, h, area = stats[:, cv2.CC_STAT_WIDTH], stats[:, cv2.CC_STAT_HEIGHT], stats[:, cv2.CC_STAT_AREA]
        # the grain of a wooden table is long and thin, and specks are tiny
        letter = (h >= 5) & (h <= 2 * size) & (w >= 2) & (w <= 4 * h) & (h <= 8 * w) & (area >= 10)
        found.append(middles[letter])
    return max(found, key=len).astype(np.float32)


def paper_around(img: np.ndarray, corners: np.ndarray) -> bool:
    """Whether it is lighter outside the outline than inside, as around a photo printed on a page."""
    lab = cv2.cvtColor(cv2.medianBlur(img, 7), cv2.COLOR_BGR2LAB).astype(np.float32)
    paper = lab[..., 0] - 2 * np.abs(lab[..., 1:] - 128).max(axis=2)
    h, w = paper.shape
    centre, step = corners.mean(axis=0), .02 * max(h, w)
    lighter = seen = 0
    for a, b in zip(corners, np.roll(corners, -1, axis=0), strict=True):
        out = np.float32([b[1] - a[1], a[0] - b[0]]) / max(float(np.linalg.norm(b - a)), 1)
        if np.dot(out, (a + b) / 2 - centre) < 0:
            out = -out
        line = a + np.linspace(.08, .92, 40)[:, None] * (b - a)
        outer, inner = line + out * step, line - out * step
        ok = ((outer >= 0) & (outer < [w, h]) & (inner >= 0) & (inner < [w, h])).all(axis=1)
        if ok.sum() < 20:
            continue
        o, i = outer[ok].astype(int), inner[ok].astype(int)
        seen += 1
        lighter += np.median(paper[o[:, 1], o[:, 0]] - paper[i[:, 1], i[:, 0]]) > 0
    return lighter * 2 > seen


def find_recipe(img: np.ndarray) -> np.ndarray | None:
    """The page's corners, or None to keep the whole photo.

    The scanner was made for forms. On a cookbook page that fills the photo, the sheet it finds is the
    picture of the dish or a tinted box, and cropping to that throws the recipe away. An untidy edge does
    no harm, so any sign of the page going on outside the outline means no crop.
    """
    corners = scanner.find_page(img)
    if corners is None or cv2.contourArea(corners.astype(np.float32)) < MIN_PAGE * img.shape[0] * img.shape[1]:
        return None
    f = min(1.0, PRINT_SIDE / max(img.shape[:2]))
    small = cv2.resize(img, None, fx=f, fy=f, interpolation=cv2.INTER_AREA)
    corners_small = (corners * f).astype(np.float32)
    grown = corners_small.mean(axis=0) + (corners_small - corners_small.mean(axis=0)) * 1.02
    letters = marks(small)
    outside = sum(cv2.pointPolygonTest(grown, (float(x), float(y)), False) < 0 for x, y in letters)
    if outside > max(MIN_LETTERS, MAX_LOST * len(letters)) or paper_around(small, corners_small):
        return None
    return corners


def cropped(img: np.ndarray) -> np.ndarray:
    corners = find_recipe(img)
    return shrink(img, scanner.MAX_SIDE) if corners is None else scanner.straighten(img, corners)


def shrink(img: np.ndarray, side: int) -> np.ndarray:
    f = side / max(img.shape[:2])
    return img if f >= 1 else cv2.resize(img, None, fx=f, fy=f, interpolation=cv2.INTER_AREA)


class Page:
    """What a small copy of the page tells: how the paper looks everywhere on it, and where the photos are."""

    def __init__(self, img: np.ndarray) -> None:
        self.img = img
        small = shrink(img, PRINT_SIDE)
        letters = marks(small)
        f = min(1.0, WORK_SIDE / max(small.shape[:2]))
        self.small = cv2.resize(small, None, fx=f, fy=f, interpolation=cv2.INTER_AREA)
        h, w = self.small.shape[:2]
        # the page without its print: letters are gone, and what is left is paper, boxes and photos
        self.bare = cv2.medianBlur(cv2.morphologyEx(self.small, cv2.MORPH_CLOSE, np.ones((13, 13), np.uint8)), 9)
        at = np.clip((letters * f).astype(int), 0, [w - 1, h - 1])
        self.letters = np.zeros((h, w), np.float32)
        self.letters[at[:, 1], at[:, 0]] = 1
        self.paper = self._paper(at) if len(letters) >= FEW_LETTERS and not self._light_print(at) else None
        if self.paper is not None and not self._is_page():
            self.paper = None
        self.varied: list[bool] = []  # for each of the photos, whether its colours vary
        self.photos = self._photos() if self.paper is not None else []

    def _light_print(self, at: np.ndarray) -> bool:
        """Whether it is a dark page. There is more paper than print, so the print pulls the average away from the middle value."""
        grey = cv2.cvtColor(self.small, cv2.COLOR_BGR2GRAY)
        pull = cv2.blur(grey, (41, 41)).astype(np.int16) - cv2.medianBlur(grey, 41)
        return float(np.mean(np.clip(pull[at[:, 1], at[:, 0]], -20, 20))) > 0

    def _paper(self, at: np.ndarray) -> np.ndarray:
        """The colour of the paper at every point: a slope through what lies behind the letters, as light falls evenly."""
        h, w = self.bare.shape[:2]
        colours = self.bare[at[:, 1], at[:, 0]].astype(np.float32)
        a = np.column_stack([np.ones(len(at)), at[:, 0] / w, at[:, 1] / h]).astype(np.float32)
        keep = np.ones(len(at), bool)
        slope = np.zeros((3, 3), np.float32)
        slope[0] = np.median(colours, axis=0)
        for _ in range(8):  # letters in tinted boxes and marks inside photos drop out one round at a time
            off = np.abs(colours - a @ slope).max(axis=1)
            keep = off <= max(12, 1.5 * float(np.median(off)))
            slope = np.linalg.lstsq(a[keep], colours[keep], rcond=None)[0].astype(np.float32)
        ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
        everywhere = np.stack([np.ones((h, w), np.float32), xs / w, ys / h], axis=2)
        seen = colours[keep]
        for _ in range(4):  # from the print out to the margins, which can lie in deeper shade than any letter
            near = np.abs(self.bare - everywhere @ slope).max(axis=2) < 1.5 * EVEN
            if near.sum() < 100:
                break
            seen = self.bare[near][::7].astype(np.float32)
            slope = np.linalg.lstsq(everywhere[near][::7], seen, rcond=None)[0].astype(np.float32)
        # past the paper that was seen the slope is a guess
        return np.clip(everywhere @ slope, np.percentile(seen, 1, axis=0), np.percentile(seen, 99, axis=0)).astype(np.float32)

    def _is_page(self) -> bool:
        """Print lies on even paper of one colour. Food is full of small marks too, but not on anything even."""
        if np.median(self.paper) < .5 * np.percentile(self.bare, 98):
            return False  # a night sky is even too, but paper is among the lightest things in a photo
        even = (np.abs(self.bare - self.paper).max(axis=2) < EVEN).astype(np.uint8)
        even = cv2.erode(cv2.morphologyEx(even, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8)), np.ones((3, 3), np.uint8))
        on_paper = float((self.letters * even).sum() / self.letters.sum())
        return on_paper > .5 or float(even.mean()) > .45

    def _photos(self) -> list[np.ndarray]:
        """Masks of the parts that are photos, biggest first."""
        h, w = self.bare.shape[:2]
        even = np.clip(self.bare / np.maximum(self.paper, 1) * 235, 0, 255).astype(np.uint8)
        lab = cv2.cvtColor(even, cv2.COLOR_BGR2LAB).astype(np.float32)
        paper = cv2.cvtColor(np.full((1, 1, 3), 235, np.uint8), cv2.COLOR_BGR2LAB)[0, 0].astype(np.float32)
        differs = (np.linalg.norm(lab - paper, axis=2) > OFF_PAPER).astype(np.uint8)
        differs = cv2.morphologyEx(differs, cv2.MORPH_OPEN, np.ones((9, 9), np.uint8))
        found = []
        for c in cv2.findContours(differs, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]:
            mask = cv2.drawContours(np.zeros((h, w), np.uint8), [c], -1, 1, -1)  # with the white plate inside it
            if self.letters[mask > 0].sum() > .3 * self.letters.sum():
                mask = mask * differs  # the table around the page: the page inside it is not a photo
            size = int(mask.sum())
            if size < MIN_PHOTO * h * w:
                continue
            inside = mask > 0
            spread = np.percentile(lab[inside], 92, axis=0) - np.percentile(lab[inside], 8, axis=0)
            crowded = self.letters[inside].sum() / size > .5 * self.letters[~inside].sum() / max(1, h * w - size)
            if spread.max() < VARIED and crowded:
                continue  # a tinted box or a shadow with print on it
            found.append((size, mask, bool(spread.max() >= VARIED)))
        found.sort(key=lambda f: -f[0])
        self.varied = [v for _, _, v in found]
        return [m for _, m, _ in found]

    def natural(self) -> np.ndarray:
        """The photo with its light put right and nothing else: white paper would look white, food like food."""
        if self.paper is None:
            return self.img
        h, w = self.img.shape[:2]
        gain = np.clip(PAPER_WHITE / np.maximum(self.paper, 1), .8, MAX_GAIN)
        return np.clip(self.img * cv2.resize(gain, (w, h), interpolation=cv2.INTER_LINEAR), 0, 255).astype(np.uint8)

    def readable(self) -> np.ndarray:
        if self.paper is None:  # food, or white print on a dark page: whitening would only spoil it
            return self.img
        if not self.photos:
            return scanner.whiten(self.img)
        h, w = self.img.shape[:2]
        mask = np.clip(sum(self.photos), 0, 1).astype(np.uint8)
        big = cv2.resize(mask * 255, (w, h), interpolation=cv2.INTER_LINEAR)
        # paper in place of the photos while the page is whitened, so they leave no dark edge on it
        hole = cv2.dilate(big, np.ones((15, 15), np.uint8)) > 0
        plain = self.img.copy()
        plain[hole] = cv2.resize(self.paper, (w, h), interpolation=cv2.INTER_LINEAR)[hole].astype(np.uint8)
        page = scanner.whiten(plain)
        soft = (cv2.GaussianBlur(cv2.dilate(big, np.ones((9, 9), np.uint8)), (0, 0), 3) / 255).astype(np.float32)[..., None]
        return (page * (1 - soft) + self.natural() * soft).astype(np.uint8)

    def dish(self) -> np.ndarray | None:
        h, w = self.small.shape[:2]
        for mask, varied in zip(self.photos, self.varied, strict=True):
            size = int(mask.sum())
            if size < MIN_DISH * h * w:
                break
            x, y, bw, bh = cv2.boundingRect(mask)
            if self.letters[y:y + bh, x:x + bw].sum() > .3 * self.letters.sum():
                continue  # most of the recipe is in there
            # a printed photo is a block; the table around a page is a frame, and a table on one side a strip
            if not varied or size < .75 * bw * bh or max(bw / bh, bh / bw) > 3.2:
                continue
            f, e = self.img.shape[1] / w, 4  # a hair inside the edge, so no paper is left
            return self.natural()[round((y + e) * f):round((y + bh - e) * f), round((x + e) * f):round((x + bw - e) * f)]
        return None


def readable(img: np.ndarray) -> np.ndarray:
    """White paper and dark print, with the photos on the page in natural colours."""
    return Page(img).readable()


def natural(img: np.ndarray) -> np.ndarray:
    return Page(img).natural()


def dish_photo(img: np.ndarray) -> np.ndarray | None:
    """The biggest photo printed on the page, or None if there is none or this is not a page."""
    return Page(img).dish()
