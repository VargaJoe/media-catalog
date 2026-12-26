# OCR files and WASM are architecture independent; build them without QEMU.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS photo-assets
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev
COPY scripts/build_photo_ocr.mjs scripts/distribution.mjs ./scripts/
COPY LICENSE NOTICE.md ./
COPY licenses/MediaCatalog-artwork.txt ./licenses/
COPY docs/licenses/ ./docs/licenses/
RUN node scripts/build_photo_ocr.mjs
COPY VERSION ./VERSION
COPY static/client-config.js ./static/client-config.js
# Keep the hosted web client's identity aligned without changing native assets.
RUN node -e 'const fs=require("node:fs"),vm=require("node:vm"),context={window:{}}; \
    vm.runInNewContext(fs.readFileSync("static/client-config.js","utf8"),context); \
    const config=context.window.MEDIA_CATALOG_CLIENT,version=fs.readFileSync("VERSION","utf8").trim(); \
    if(!config||config.native!==false||config.platform!=="web"||!/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(version))throw Error("Invalid web build identity"); \
    config.version=version;fs.writeFileSync("static/client-config.js","window.MEDIA_CATALOG_CLIENT = "+JSON.stringify(config)+";\n");'

FROM python:3.11-slim AS server-build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates
COPY requirements.txt .
RUN pip install --no-cache-dir --prefix=/install -r requirements.txt
# Compile only server inputs in an intermediate stage. A later deletion in
# the runtime image would leave the original files in an earlier layer.
COPY src/ src/
COPY main.py .
COPY scripts/catalog.py scripts/catalog_backup.py scripts/catalog_mcp.py scripts/catalog_access.py scripts/
RUN python -m compileall -q -b --invalidation-mode unchecked-hash main.py src scripts && \
    find src scripts -type f ! -name '*.pyc' -delete

FROM python:3.11-slim
WORKDIR /app
LABEL org.opencontainers.image.licenses="LicenseRef-MediaCatalog-1.1 AND LicenseRef-MediaCatalog-Artwork-1.1"
COPY --from=server-build /install/ /usr/local/
COPY --from=server-build /app/main.pyc ./
COPY --from=server-build /app/src/ src/
COPY --from=server-build /app/scripts/ scripts/
COPY --from=photo-assets /app/LICENSE /app/NOTICE.md /app/VERSION ./
COPY --from=photo-assets /app/licenses/ licenses/
COPY packaging/notices/ply/ packaging/notices/ply/
COPY packaging/notices/pyz3950/ packaging/notices/pyz3950/
COPY static/ static/
COPY --from=photo-assets /app/static/photo-ocr /app/static/photo-ocr
COPY --from=photo-assets /app/static/client-config.js /app/static/client-config.js
COPY --from=photo-assets /app/static/terms.txt /app/static/terms.txt
RUN mkdir -p /app/media/covers

EXPOSE 8000
ENV DOCKER_CONTAINER=1
CMD ["python", "main.pyc"]
