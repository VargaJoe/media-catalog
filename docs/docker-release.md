# Build and inspect the server image

Run these commands from the repository root with Docker using Linux containers.

```sh
docker build -t media-catalog:review .
docker image inspect media-catalog:review
docker image history --no-trunc media-catalog:review
```

The [Dockerfile](../Dockerfile) builds browser recognition assets with Node.js
and compiles the Python server in a separate build stage. The runtime starts
`python main.pyc` from `/app` and listens on container port 8000. Its maintenance
scripts under `/app/scripts/` also have the `.pyc` extension. Use the `.py`
scripts when working in a source checkout.

## Test locally

The [local Compose configuration](../compose.local.yml) builds its own local
tag from the same Dockerfile. For a fresh test, select an unused host port
and a new data directory using the [local settings](local-server.md). Start
the service, wait for the health check and open the browser app. Add a test
item with a cover and verify both survive a restart.

## Inspect the runtime layers

For an archive suitable for inspection, run

```sh
docker image save --output media-catalog-review.tar media-catalog:review
```

Read the image manifest and inspect each referenced layer, including files
later replaced or removed. Check for the expected application files, runtime
dependencies, terms and notices. Exclude local settings, credentials,
databases and test media. Keep the image archive outside the source delivery.
See the [distribution checklist](distribution.md) for matching source and
component requirements.
