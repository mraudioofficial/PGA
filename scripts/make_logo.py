"""Draws the PGA mark and its derived files (run from the repo root: python3 scripts/make_logo.py).
Writes app/brand/pga-128.png (the editor's icon), app/public/favicon-32.png, favicon.png (180), docs/pga-512.png and docs/banner.png."""
from PIL import Image, ImageDraw, ImageFont

C0, C1, C2, INK = (22, 16, 64), (236, 0, 140), (255, 150, 30), (22, 16, 64)
FONTS = ['/System/Library/Fonts/Supplemental/Arial Black.ttf', '/System/Library/Fonts/Helvetica.ttc',
         '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf']

def font(size):
    for p in FONTS:
        try: return ImageFont.truetype(p, size)
        except Exception: pass
    return ImageFont.load_default()

def mark(size, ss=4):
    """The tile: gradient, PGA, and a pen path with two anchor points. Drawn at ss times the size and scaled down."""
    N = size * ss; u = N / 128
    grad = Image.new('RGB', (N, N)); px = grad.load()
    for y in range(N):
        for x in range(N):
            t = (x + y) / (2 * N)
            a, b, k = (C0, C1, t / 0.6) if t < 0.6 else (C1, C2, (t - 0.6) / 0.4)
            px[x, y] = tuple(int(a[i] + (b[i] - a[i]) * k) for i in range(3))
    img = Image.new('RGBA', (N, N), (0, 0, 0, 0))
    m = Image.new('L', (N, N), 0); ImageDraw.Draw(m).rounded_rectangle((0, 0, N - 1, N - 1), radius=26 * u, fill=255)
    img.paste(grad, (0, 0), m)
    d = ImageDraw.Draw(img); f = font(int(50 * u))
    d.text(((N - d.textlength('PGA', font=f)) / 2, 22 * u), 'PGA', font=f, fill=(255, 255, 255, 255))
    pts = [(20, 100), (44, 84), (84, 116), (108, 98)]
    def bez(t):
        w = ((1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3)
        return (sum(c * p[0] for c, p in zip(w, pts)) * u, sum(c * p[1] for c, p in zip(w, pts)) * u)
    d.line([bez(i / 80) for i in range(81)], fill=(255, 255, 255, 255), width=int(5 * u), joint='curve')
    for x, y in (pts[0], pts[3]):
        r = 6 * u; d.rectangle((x * u - r, y * u - r, x * u + r, y * u + r), fill=(255, 255, 255, 255), outline=INK + (255,), width=int(2 * u))
    return img.resize((size, size), Image.LANCZOS)

def banner(w=1280, h=320):
    bg = Image.new('RGB', (w, h), C0); d = ImageDraw.Draw(bg)
    for x in range(w):                                   # a soft glow from the right
        k = max(0, (x - w * 0.45) / (w * 0.55)) ** 2
        d.line((x, 0, x, h), fill=tuple(int(C0[i] + (C1[i] - C0[i]) * k * 0.55) for i in range(3)))
    bg = bg.convert('RGBA'); bg.alpha_composite(mark(220), (60, 50))
    d = ImageDraw.Draw(bg)
    d.text((330, 78), 'PGA', font=font(110), fill=(255, 255, 255, 255))
    d.text((334, 205), 'Production Grade Art', font=font(40), fill=(255, 255, 255, 235))
    d.text((334, 255), 'Drop in a drawing or a picture. Get clean, separated vector art.', font=font(22), fill=(255, 255, 255, 190))
    return bg.convert('RGB')

if __name__ == '__main__':
    mark(128).save('app/brand/pga-128.png')
    mark(32).save('app/public/favicon-32.png'); mark(180).save('app/public/favicon.png')
    mark(512).save('docs/pga-512.png'); banner().save('docs/banner.png', optimize=True)
