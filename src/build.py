# Собирает index.html из частей: python3 src/build.py
from pathlib import Path
d = Path(__file__).parent
s = (d / 'page.html').read_text()
s = s.replace('/*DSP*/', (d / 'dsp.js').read_text())
s = s.replace('/*PICO*/', (d / 'pico.js').read_text().replace('pico = {}', 'const pico = {}', 1))
s = s.replace('/*CASCADE*/', (d / 'facefinder.b64').read_text().strip())
(d.parent / 'index.html').write_text(s)
