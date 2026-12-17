#!/usr/bin/env bash
set -e

# All writes stay in /build, the dedicated ignored .build/android-python bind mount.
export NDK_HOME=/opt/android-sdk/ndk/27.3.13750724
export ANDROID_ABIS='arm64-v8a x86_64'
export PYTHON_BUILD_RELEASE=20260730
export PIP_EXTRA_INDEX_URL=https://pypi.flet.dev
export PIP_FIND_LINKS=/build/downloads
export UV_NATIVE_TLS=true
export PYTHONUNBUFFERED=1
FORGE=/work/mobile-forge-b38989fa3954c8a491347bdce4196dedeacae399
if [ ! -d "$FORGE" ]; then
    mkdir -p /work
    tar -xzf /build/downloads/mobile-forge.tar.gz -C /work
fi
cd "$FORGE"
mkdir -p downloads
# Reuse an interrupted first build's source tarball; extraction and compilation
# run on a dedicated Linux volume, avoiding slow Windows bind-mount metadata I/O.
CACHED_SUPPORT=/build/downloads/python-android-mobile-forge-3.12.13.tar.gz
if [ -f "$CACHED_SUPPORT" ] && [ ! -f downloads/python-android-mobile-forge-3.12.13.tar.gz ]; then
    cp "$CACHED_SUPPORT" downloads/
fi
cp README.rst README.md
cp /config/pillow-13-android.patch recipes/pillow/patches/setup-12.x.patch
cp /build/downloads/Pillow-13.0.0.tar.gz downloads/
sed -i 's|crossenv@flet|crossenv@e5e615651f794d060d9484eab463861fef2a2019|' pyproject.toml
# The builder already contains the exact host CPython micro-version. Avoid uv's
# embedded download catalogue (which predates Python 3.12.13 in uv 0.10.2).
sed -i 's|uv venv --seed --python-preference only-managed --python="$PYTHON_VERSION" $venv_dir|uv venv --seed --python=/usr/local/bin/python3.12 $venv_dir|' setup.sh
python /config/configure-forge.py
source ./setup.sh 3.12 android
export PIP_CONSTRAINT=/config/pillow-build-constraints.txt
forge --clean android:24:arm64-v8a pillow:13.0.0:1
forge --clean android:24:x86_64 pillow:13.0.0:1
mkdir -p /build/native-dist
cp dist/pillow-13.0.0-1-cp312-cp312-android_24_{arm64_v8a,x86_64}.whl /build/native-dist/
python -m pip freeze > /build/native-build-environment.txt
