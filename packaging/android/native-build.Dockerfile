FROM python:3.12.13-bookworm@sha256:3cd9086bdb30f7c9bc08a3fa621d9842e0d3f6f9291aeb4677e0547817c10b12
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git patch build-essential cmake pkg-config unzip patchelf \
    && rm -rf /var/lib/apt/lists/*
RUN python -m pip install --no-cache-dir uv==0.10.2
ENV ANDROID_HOME=/opt/android-sdk ANDROID_SDK_ROOT=/opt/android-sdk
RUN mkdir -p /opt/android-sdk/ndk && curl -fsSL \
    https://dl.google.com/android/repository/android-ndk-r27d-linux.zip \
    -o /tmp/ndk.zip && unzip -q /tmp/ndk.zip -d /opt/android-sdk/ndk \
    && mv /opt/android-sdk/ndk/android-ndk-r27d /opt/android-sdk/ndk/27.3.13750724 \
    && rm /tmp/ndk.zip
WORKDIR /build
