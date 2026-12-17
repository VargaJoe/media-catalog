"""Opt-in public fixtures. Copyrighted pixels go only to ignored artifacts, never Git."""
import argparse
import hashlib
import json
from pathlib import Path
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = [
    {"file": "mora-2019.jpg", "url": "https://mora.hu/content/2018/7/Product/300/A-kis-herceg-kartonalt-web.jpg",
     "source": "https://mora.hu/konyv/a-kis-herceg-ronay-gyorgy-klasszikus-forditasaban-puha-koteses-valtozat", "isbn": "9789634157939", "year": 2019},
    {"file": "mora-2016.jpg", "url": "https://cdn.antikvarium.hu/foto/nagy/48108565.jpg",
     "source": "https://www.antikvarium.hu/konyv/antoine-de-saint-exupery-a-kis-herceg-1198020-0", "isbn": "9789634152828", "year": 2016},
    {"file": "mora-2016-back.jpg", "url": "https://cdn.antikvarium.hu/foto/nagy/48108566.jpg",
     "source": "https://www.antikvarium.hu/konyv/antoine-de-saint-exupery-a-kis-herceg-1198020-0"},
]

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--download-public-fixtures', action='store_true', required=True)
    parser.parse_args()
    destination = ROOT / 'artifacts/photo-fixtures/android'
    destination.mkdir(parents=True, exist_ok=True)
    records = []
    for fixture in FIXTURES:
        request = Request(fixture['url'], headers={'User-Agent': 'MediaCatalog-local-validation/1'})
        with urlopen(request, timeout=20) as response:
            data = response.read(5 * 1024 * 1024 + 1)
        if not data or len(data) > 5 * 1024 * 1024:
            raise ValueError('Public image exceeds the fixture limit')
        (destination / fixture['file']).write_bytes(data)
        records.append({**fixture, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
    (destination / 'sources.json').write_text(json.dumps(records, ensure_ascii=False, indent=2), encoding='utf-8')
    # A cover's ISBN is often not visible; never require the model to invent it.
    (destination / 'photo-fixtures.json').write_text(json.dumps({'fixtures': [{'file': r['file']} for r in records]}, indent=2), encoding='utf-8')
    print('Downloaded 3 public images for two editions to ignored artifacts.')

if __name__ == '__main__':
    main()
