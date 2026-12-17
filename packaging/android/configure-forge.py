"""Apply bounded build-tool adaptations to the pinned mobile-forge checkout."""
from pathlib import Path

forge = Path('/work/mobile-forge-b38989fa3954c8a491347bdce4196dedeacae399')


def adapt(relative: str, original: str, replacement: str) -> None:
    path = forge / relative
    content = path.read_text()
    if replacement in content:
        return
    if content.count(original) != 1:
        raise RuntimeError(f'Pinned forge source no longer matches: {relative}')
    path.write_text(content.replace(original, replacement))


adapt('setup.sh', 'uv pip install -e .',
      'uv pip install -e . -c /config/forge-build-constraints.txt')
# Resolve native link dependencies only from the hash-verified local wheel cache.
# Universal build backend packages continue to use their exact constrained pins.
adapt('src/forge/cross.py',
      '+ (["--extra-index-url", "https://pypi.flet.dev"])',
      '+ (["--no-index"] if packages and all(p.startswith("flet-") for p in packages) '
      'else ["--extra-index-url", "https://pypi.flet.dev"])')
