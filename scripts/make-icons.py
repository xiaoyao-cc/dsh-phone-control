import sys, os
from PIL import Image, ImageChops

src = sys.argv[1]
outdir = sys.argv[2]
img = Image.open(src).convert("RGB")

# 去掉纯色背景（取左上角像素作为背景色）
bg = Image.new("RGB", img.size, img.getpixel((0, 0)))
diff = ImageChops.difference(img, bg)
bbox = diff.getbbox()
if bbox:
    img = img.crop(bbox)

w, h = img.size
side = max(w, h)
pad = int(side * 0.06)
canvas = Image.new("RGB", (side + pad * 2, side + pad * 2), (255, 255, 255))
canvas.paste(img, ((side - w) // 2 + pad, (side - h) // 2 + pad))

sizes = {
    "mipmap-mdpi": 48,
    "mipmap-hdpi": 72,
    "mipmap-xhdpi": 96,
    "mipmap-xxhdpi": 144,
    "mipmap-xxxhdpi": 192,
}
for folder, px in sizes.items():
    d = os.path.join(outdir, "res", folder)
    os.makedirs(d, exist_ok=True)
    canvas.resize((px, px), Image.LANCZOS).save(os.path.join(d, "ic_launcher.png"), "PNG")

canvas.resize((512, 512), Image.LANCZOS).save(os.path.join(outdir, "icon-512.png"), "PNG")
canvas.resize((192, 192), Image.LANCZOS).save(os.path.join(outdir, "icon-192.png"), "PNG")
print("done", canvas.size)
