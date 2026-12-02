"""Generates the home-screen icons (docs/icon-*.png) with no dependencies."""
import math, os, struct, zlib

def png(size, path):
    rows = []
    c = size / 2
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            t = (x + y) / (2 * size)
            r, g, b = int(255 * (1 - t) + 123 * t), int(79 * (1 - t) + 92 * t), int(139 * (1 - t) + 255 * t)
            d = math.hypot(x - c, y - c) / size
            if d < 0.36:                       # vinyl record
                groove = 0.5 + 0.5 * math.sin(d * 260)
                v = int(18 + 14 * groove)
                r, g, b = v, v, v + 6
                if d < 0.13:                   # label
                    r, g, b = 255, 255, 255
                    if d < 0.025:
                        r, g, b = 30, 20, 50
            row += bytes((r, g, b))
        rows.append(bytes(row))
    raw = zlib.compress(b"".join(rows), 9)
    def chunk(t, d): return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)) + chunk(b"IDAT", raw) + chunk(b"IEND", b""))

out = os.path.join(os.path.dirname(__file__), "..", "docs")
for s in (180, 512):
    png(s, os.path.join(out, f"icon-{s}.png"))
print("icons written")
