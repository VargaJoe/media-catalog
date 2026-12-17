# Back up a server catalog

Keep the SQLite database (`library.db`) and attachments (`media/`) together.
The following example targets the default [local Compose](local-server.md)
directory. For another mount, substitute its actual host directory in every
command. The CLI defaults to the repository root when `--data-root` is omitted.

Use Python 3.12 in a virtual environment with the server dependencies installed
(`python -m pip install -r requirements.txt`, with Git available). Run these
steps from the repository root. Confirm that the service has stopped and no
other process is writing to the catalog before using `--server-stopped`.

```sh
docker compose -f compose.local.yml stop
docker compose -f compose.local.yml ps --all
```

## Create and check the archive

```sh
python scripts/catalog.py backup --data-root .local/media-catalog --server-stopped
python scripts/catalog.py verify --data-root .local/media-catalog
python scripts/catalog.py test-restore --data-root .local/media-catalog
```

The backup goes in `backups/` under the selected data root. Verification and
the restore test default to the latest `.mcbackup` file there. Pass
`--package` with the exact archive path to check a different snapshot.
The restore test opens a temporary copy through a separate loopback API
and checks its records and media. It leaves the live database in place.

Keep a second copy of the verified archive on separate storage. Preserve
environment settings and any custom path configuration separately. Treat
backups as private catalog data.

```sh
docker compose -f compose.local.yml up -d
```

The guided menu in `python scripts/catalog.py` also offers a production
restore. That action replaces live files and controls the deployment Compose
service. For a local trial, use the isolated restore test above.
