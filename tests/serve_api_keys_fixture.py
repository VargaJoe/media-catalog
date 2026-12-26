"""Disposable real owner API with an empty private key registry; no owner files."""
import os
from pathlib import Path
import tempfile

from serve_remote_fixture import main
from api.credential_registry import write_private_new


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='media-catalog-keys-e2e-') as temporary:
        registry = Path(temporary) / 'private' / 'registry.json'
        registry.parent.mkdir(mode=0o700)
        write_private_new(registry, {'schema_version': 2, 'credentials': []})
        os.environ['MEDIA_CATALOG_AGENT_CREDENTIALS_FILE'] = str(registry)
        main()
