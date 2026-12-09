"""Regenerates icons/icon{16,32,48,128}.png. Requires Pillow: pip install pillow"""

import math
from pathlib import Path

from PIL import Image, ImageDraw

OUT_DIR = Path(__file__).resolve().parent.parent / "icons"
SIZES = (16, 32, 48, 128)
CANVAS = 512  # draw large, then downscale for anti-aliasing
BACKGROUND = (201, 100, 66, 255)
FOREGROUND = (255, 255, 255, 255)


def gear(cx, cy, root_radius, tip_radius, teeth, steps=16):
    step = 2 * math.pi / teeth
    points = []

    def arc(radius, start, end):
        for i in range(steps + 1):
            angle = start + (end - start) * i / steps
            points.append((cx + radius * math.cos(angle), cy + radius * math.sin(angle)))

    for k in range(teeth):
        base = k * step - math.pi / 2
        arc(root_radius, base, base + step * 0.40)
        arc(tip_radius, base + step * 0.50, base + step * 0.90)
    return points


def main():
    image = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((0, 0, CANVAS - 1, CANVAS - 1), radius=112, fill=BACKGROUND)
    center = CANVAS / 2
    draw.polygon(gear(center, center, 148, 196, teeth=8), fill=FOREGROUND)
    hole = 62
    draw.ellipse((center - hole, center - hole, center + hole, center + hole), fill=BACKGROUND)

    OUT_DIR.mkdir(exist_ok=True)
    for size in SIZES:
        image.resize((size, size), Image.LANCZOS).save(OUT_DIR / f"icon{size}.png")
        print(f"icons/icon{size}.png")


if __name__ == "__main__":
    main()
