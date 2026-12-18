"""Contact sheet: python sheet.py out.jpg columns width first.jpg second.jpg ..."""
import sys
from PIL import Image
out, cols, width, files = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4:]
ims = [Image.open(f).convert('RGB') for f in files]
h = round(width * ims[0].height / ims[0].width)
rows = (len(ims) + cols - 1) // cols
sheet = Image.new('RGB', (cols * width, rows * h))
for i, im in enumerate(ims):
    sheet.paste(im.resize((width, h), Image.LANCZOS), ((i % cols) * width, (i // cols) * h))
sheet.save(out, quality=90)
