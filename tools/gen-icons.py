"""Generate PWA icons for Feast Attendance from the favicon.svg design
(green rounded square #2F5D50 + white serif "F"). Outputs to assets/:
  icon-32.png, icon-192.png, icon-512.png (transparent corners),
  icon-maskable-512.png (full-bleed green, content in the 80% safe zone).
Requires Pillow. Run: python tools/gen-icons.py
"""
import os
from PIL import Image, ImageDraw, ImageFont

GREEN = (47, 93, 80, 255)       # #2F5D50
WHITE = (255, 255, 255, 255)
TRANSPARENT = (0, 0, 0, 0)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "assets")

FONT_CANDIDATES = [
    r"C:\Windows\Fonts\georgiab.ttf",
    r"C:\Windows\Fonts\georgia.ttf",
    r"C:\Windows\Fonts\timesbd.ttf",
    r"C:\Windows\Fonts\times.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
]

def load_font(px):
    for path in FONT_CANDIDATES:
        if os.path.exists(path):
            return ImageFont.truetype(path, px)
    return ImageFont.load_default()

def draw_f(img, cap_ratio=0.62, y_shift=0.02):
    """Center a capital F on the image. cap_ratio = cap height / canvas size."""
    size = img.width
    font = load_font(int(size * cap_ratio))
    d = ImageDraw.Draw(img)
    bbox = d.textbbox((0, 0), "F", font=font)
    w = bbox[2] - bbox[0]
    h = bbox[3] - bbox[1]
    x = (size - w) / 2 - bbox[0]
    y = (size - h) / 2 - bbox[1] + size * y_shift
    d.text((x, y), "F", font=font, fill=WHITE)
    return img

def any_icon(size):
    """Rounded green square (transparent corners) + white F."""
    img = Image.new("RGBA", (size, size), TRANSPARENT)
    d = ImageDraw.Draw(img)
    radius = int(size * 0.19)
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=GREEN)
    return draw_f(img)

def maskable_icon(size=512):
    """Full-bleed green square + F kept inside the 80% safe zone circle."""
    img = Image.new("RGBA", (size, size), GREEN)
    content = any_icon(int(size * 0.62))
    paste_x = (size - content.width) // 2
    paste_y = (size - content.height) // 2
    img.alpha_composite(content, (paste_x, paste_y))
    return img

def main():
    os.makedirs(OUT, exist_ok=True)
    specs = {
        "icon-32.png": any_icon(32),
        "icon-192.png": any_icon(192),
        "icon-512.png": any_icon(512),
        "icon-maskable-512.png": maskable_icon(512),
    }
    for name, img in specs.items():
        path = os.path.join(OUT, name)
        img.convert("RGB").save(path, "PNG") if name == "icon-maskable-512.png" else img.save(path, "PNG")
        print("wrote", path, img.size)

if __name__ == "__main__":
    main()
