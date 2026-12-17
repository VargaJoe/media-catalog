# Local browser server

Run Docker with Linux containers and Compose 2.24 or later. These commands
work from the repository root. Start the server and inspect its health with

```sh
docker compose -f compose.local.yml up -d --build
docker compose -f compose.local.yml ps
docker compose -f compose.local.yml logs --tail 80
```

The health check queries `/api/server-info`. Open
[http://localhost:8085](http://localhost:8085) once the service is healthy.
The loopback binding limits connections to this computer. For the optional
login, copy [the settings example](../.env.local.example) to `.env.local`
and set `MEDIA_CATALOG_PASSWORD`. Put optional provider keys in that same
private file. Reapply the startup command after editing it.

## Choose a port or data directory

Set these variables in the shell that runs Compose. The service reads its
own configuration separately from the file named in the last row.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MEDIA_CATALOG_LOCAL_PORT` | `8085` | Published port on loopback |
| `MEDIA_CATALOG_LOCAL_DATA_DIR` | `./.local/media-catalog` | Directory containing `library.db` and `media/` |
| `MEDIA_CATALOG_LOCAL_ENV_FILE` | `.env.local` | Optional service settings |

Keep the same overrides for subsequent commands. Use a separate data
directory for each running server. If a catalog appears empty after changing
the mount, check the selected directory before adding anything.

## Stop and reopen

```sh
docker compose -f compose.local.yml stop
docker compose -f compose.local.yml up -d
```

Docker restarts the service automatically unless it was explicitly stopped.
The bind mount keeps data across rebuilds and container removal. Deleting the
data directory removes the catalog. Make a [backup](library-structure.md)
before moving it.
