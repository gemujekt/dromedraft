#!/usr/bin/env python3
"""Joins the frames of tools/readme-animations.mjs into one GIF.

    python3 tools/frames-to-gif.py frames.json out.gif

frames.json is a list of [picture, milliseconds]. Needs Pillow.
"""
from collections import Counter
import json
import sys

from PIL import Image

frames = json.load(open(sys.argv[1], encoding='utf-8'))
pictures = [Image.open(path).convert('RGB') for path, _ in frames]
# One palette for all frames, so colors do not flicker. The interface has many
# flat surfaces: their exact colors come first, the rest is for icons and edges.
counts = Counter()
for picture in pictures:
    for count, color in picture.getcolors(picture.width * picture.height):
        counts[color] += count
exact = []
for color, _ in counts.most_common(4000):
    if all(sum(abs(a - b) for a, b in zip(color, other)) > 8 for other in exact):
        exact.append(color)
    if len(exact) == 176:
        break
sample = pictures[::max(1, len(pictures) // 12)] + [pictures[-1]]
width, height = pictures[0].size
sheet = Image.new('RGB', (width, height * len(sample)))
for index, picture in enumerate(sample):
    sheet.paste(picture, (0, index * height))
rest = sheet.quantize(79, method=Image.Quantize.MAXCOVERAGE).getpalette()[:79 * 3]
palette = Image.new('P', (1, 1))
palette.putpalette([value for color in exact for value in color] + rest)
reduced = [picture.quantize(palette=palette, dither=Image.Dither.NONE) for picture in pictures]
reduced[0].save(sys.argv[2], save_all=True, append_images=reduced[1:], duration=[ms for _, ms in frames], loop=0, optimize=False, disposal=1)
