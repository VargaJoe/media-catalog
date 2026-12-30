# Architecture and development

See [VMCS skin packages](vmcs.md) for the shelf, quick view and item sheet
templates, authoring guide and compatibility rules.

## Follow a request

1. [The shared interface](../static/index.html) loads the app shell and
   [catalog client](../static/catalog-client.js). The client resolves the
   selected catalog and sends requests to the appropriate API.
2. [FastAPI](../src/api/main.py) configures the app and connects request
   handlers to catalog services. See [authentication](../src/api/auth.py),
   [tracking](../src/api/tracking.py), [book photos](../src/api/book_photo.py),
   [CLZ uploads](../src/api/clz_uploads.py) and [enrichment](../src/api/enrichment.py).
3. [Domain code](../src/domain/) handles catalog rules and import processing.
   [Repositories](../src/repositories/) and [infrastructure](../src/infrastructure/)
   handle storage, provider integrations and backup operations. Keep the
   database and media together when [backing up](library-structure.md).

## Runtime entry points

| Target | Entry point | UI assets |
| --- | --- | --- |
| Browser | [Server launcher](../main.py) | Server-hosted [static files](../static/) |
| Windows | [Desktop launcher](../desktop.py) and [runtime](../desktop_runtime.py) | `build/client-windows/` |
| Android | [Capacitor app](../android/app/src/main/) with [embedded Python](../android/app/src/main/python/) | `mobile/www/` before Capacitor sync |

The installed apps start a local engine when working on a device catalog.
Remote mode uses the selected server. The [client build](../scripts/build_client_web.mjs)
copies the shared interface and writes a platform-specific configuration.
Edit the source in `static/`, then regenerate the assets.

## Run checks from source

Use Git, Python 3.12 in a fresh virtual environment, Node.js 22 and npm.
From the repository root in PowerShell, run

```powershell
python -m pip install -r requirements-dev.txt
npm ci --ignore-scripts --no-fund
New-Item -ItemType Directory -Force .build | Out-Null
$env:PYTHONPATH = "src"
python -m unittest discover -s tests -p "test_*.py"
npm run test:client
node --test tests/docker_web_build.test.cjs
npm run build:client:windows
npm run build:client:android
```

The client builds also generate OCR assets and app terms. To generate only the
browser resources, run `npm run build:photo-ocr`. Use the
[local server](local-server.md) to try the UI and the [native build guide](beta-packaging.md)
for packaged client checks. Use disposable catalogs for import and editing tests.
