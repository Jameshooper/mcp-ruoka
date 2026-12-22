"""For the tests: size and colours of the JPEG on stdin, as JSON. The argument lists points as shares, e.g.
[[0.5, 0.5]], each answered with its [red, green, blue]."""
import json
import sys

import cv2
import numpy as np

img = cv2.imdecode(np.frombuffer(sys.stdin.buffer.read(), np.uint8), cv2.IMREAD_COLOR)
h, w = img.shape[:2]
points = [np.median(img[max(int(y * h) - 4, 0):int(y * h) + 5, max(int(x * w) - 4, 0):int(x * w) + 5], axis=(0, 1))[::-1].tolist()
          for x, y in json.loads(sys.argv[1])]
print(json.dumps({"width": w, "height": h, "points": points, "white": float((img.min(axis=2) > 245).mean())}))
