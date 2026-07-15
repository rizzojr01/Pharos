#!/bin/sh
# Renders poster.html to a print-ready 40x30in PDF (and a preview PNG).
set -e
cd "$(dirname "$0")"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

"$CHROME" --headless --disable-gpu --no-pdf-header-footer \
  --print-to-pdf=poster_40x30.pdf "file://$PWD/poster.html"

# Full-size capture (poster is 3840x2880 CSS px at 96 dpi), downscaled to a
# 1920px preview for quick visual checks
"$CHROME" --headless --disable-gpu --hide-scrollbars \
  --window-size=3840,2880 \
  --screenshot=poster_preview.png "file://$PWD/poster.html"
sips -Z 1920 poster_preview.png >/dev/null

echo "wrote poster_40x30.pdf + poster_preview.png"
