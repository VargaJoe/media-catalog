# Media Catalog

Media Catalog keeps books, comics, movies, music, games and board games in one
searchable catalog. Add items by hand, identify a book from a photo or preview
a CLZ import. Link contributors and series, make ordered lists across media,
and track progress through repeated readings, viewings and play sessions.

## Choose where your data lives

| How you open the app | Where changes are saved |
| --- | --- |
| Browser | On the server that serves the page |
| Windows or Android with a local catalog | On the device, with offline access to stored records and covers |
| Windows or Android connected to an HTTPS server | On that server, shared with its browser interface |

Local and remote catalogs are independent. To see the same changes on several
devices, connect them to the same server. External metadata searches need a
network connection even when working with a local catalog.

## Browse a catalog

Choose a field and direction together in the catalog header. You can sort by
title, creator, publication year, original publication date, acquisition date,
date added or last modification. Each client remembers the choice separately
for each catalog. Filtering and sorting apply to all matches before the app
shows a page of up to 100 items. Missing values appear last in either direction.

Creator order uses linked authors, writers, directors, album artists or designers
according to the media type. For music and games the app also checks the album
artist or developer metadata. Free-text authors remain searchable and provide
the fallback on older servers.

## Try it in a browser

From the repository root, use Docker with Linux containers and Compose 2.24
or later. The first build downloads the dependencies and recognition models.

```sh
docker compose -f compose.local.yml up -d --build
docker compose -f compose.local.yml ps
```

When the service is healthy, open [Media Catalog](http://localhost:8085).
The default local setup listens on loopback and opens without a password.
To require a login, set `MEDIA_CATALOG_PASSWORD` in a private `.env.local`
using [the example](.env.local.example) and run the first command again.

```sh
docker compose -f compose.local.yml stop
```

The catalog stays in `.local/media-catalog/`. Use the same startup command
to reopen it. See [server settings](docs/local-server.md) and
[backup and restore checks](docs/library-structure.md).

## Guides

- [Open a catalog, add items and track progress](docs/catalogs.md)
- [Organize series and personal lists](docs/collections.md)
- [Review book metadata and measurements](docs/enrichment.md)
- [Connect through HTTP or MCP](docs/agent-connection.md)
- [Explore the architecture and run tests](docs/ARCHITECTURE.md)
- [Build the Windows and Android apps](docs/beta-packaging.md)

## Terms and attribution

Copyright (c) 2025-2026 VargaJoe.

The [Media Catalog Code License 1.1](LICENSE) permits noncommercial use
of the original code. Commercial use, including business integrations and
paid services, requires separate prior written permission.
[Separate terms](licenses/MediaCatalog-artwork.txt) cover original branding,
artwork and creative designs. See [NOTICE](NOTICE.md),
[photo recognition components](docs/licenses/PHOTO-THIRD-PARTY-NOTICES.md)
and the [distribution checklist](docs/distribution.md).

Before submitting work, read the [contribution process](CONTRIBUTING.md).
