FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data \
    YTDLP_PATH=yt-dlp \
    FFMPEG_PATH=ffmpeg \
    FFPROBE_PATH=ffprobe \
    WHISPER_CLI=/opt/whisper/bin/whisper-cli \
    WHISPER_MODEL=/opt/whisper/models/ggml-tiny.en.bin

# FFmpeg renders the Reels. Python runs yt-dlp. DejaVu fonts cover extra caption languages.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        ffmpeg \
        python3 \
        python3-pip \
        fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

# yt-dlp with its default helpers and the EJS challenge solver used by YouTube.
RUN python3 -m pip install --no-cache-dir --break-system-packages "yt-dlp[default]" yt-dlp-ejs

# Optional offline speech recognition for subtitles when a source has no caption track.
RUN mkdir -p /opt/whisper/models \
    && curl -L -o /tmp/whisper-bin.tar.gz https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-ubuntu-x64.tar.gz \
    && tar -xzf /tmp/whisper-bin.tar.gz -C /opt/whisper \
    && mv /opt/whisper/whisper-bin-ubuntu-x64 /opt/whisper/bin \
    && curl -L -o /opt/whisper/models/ggml-tiny.en.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en.bin \
    && curl -L -o /opt/whisper/models/ggml-base.en.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin \
    && rm -f /tmp/whisper-bin.tar.gz

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY . .

RUN mkdir -p /app/data/media /app/data/tmp

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=6s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
