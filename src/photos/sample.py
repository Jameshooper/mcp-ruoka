"""A made-up phone photo for the tests: a cookbook page with a picture of a dish, lying at an angle on a table,
half in shadow. With "close" the page fills the photo, as when it is held right over the book.
Written to stdout as a JPEG."""
import sys

import cv2
import numpy as np

W, H = 1200, 1600
page = np.full((1400, 1000, 3), 235, np.uint8)
cv2.putText(page, "Tomato soup", (70, 120), cv2.FONT_HERSHEY_SIMPLEX, 2, (30, 30, 30), 5)
cv2.rectangle(page, (100, 200), (899, 699), (120, 170, 190), -1)
cv2.circle(page, (500, 450), 200, (40, 50, 200), -1)  # the soup, red (blue, green, red)
for i, line in enumerate(("1 kg tomatoes", "2 onions", "500 ml stock", "Chop and fry the onions.", "Add the rest and simmer", "for 30 minutes.")):
    cv2.putText(page, line, (80, 820 + 90 * i), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (40, 40, 40), 3)
if "close" in sys.argv:
    photo = page
else:
    corners = np.float32([(190, 130), (1010, 190), (1060, 1420), (120, 1360)])
    matrix = cv2.getPerspectiveTransform(np.float32([(0, 0), (1000, 0), (1000, 1400), (0, 1400)]), corners)
    photo = np.full((H, W, 3), (60, 80, 110), np.uint8)
    mask = cv2.warpPerspective(np.full((1400, 1000), 255, np.uint8), matrix, (W, H))
    photo[mask > 0] = cv2.warpPerspective(page, matrix, (W, H))[mask > 0]
photo = (photo * np.linspace(1, .55, photo.shape[1], dtype=np.float32)[None, :, None]).astype(np.uint8)
sys.stdout.buffer.write(cv2.imencode(".jpg", photo, [cv2.IMWRITE_JPEG_QUALITY, 90])[1].tobytes())
