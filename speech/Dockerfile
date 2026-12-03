FROM nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.9.5 /uv /usr/local/bin/uv
# yt-dlp runs YouTube's player JavaScript to get stream URLs.
COPY --from=denoland/deno:bin-2.1.4 /deno /usr/local/bin/deno

WORKDIR /app
ENV UV_LINK_MODE=copy UV_PYTHON_INSTALL_DIR=/opt/python HF_HOME=/data/hf
COPY .python-version pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY src ./src
RUN uv sync --frozen --no-dev

VOLUME /data
EXPOSE 8100
ENTRYPOINT ["uv", "run", "--frozen", "--no-dev", "fiber-speech", "--db", "/data/speech.sqlite", "--host", "0.0.0.0"]
