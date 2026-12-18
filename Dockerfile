# InkPrep API/Worker image. Build context is restricted by .dockerignore so
# private data (data/, .env*, reports, tests, docs) never enters the image.

FROM node:22-bookworm-slim AS deps
WORKDIR /app
ENV PNPM_HOME=/pnpm
ENV PATH="/pnpm:$PATH"
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3410 \
    HOST=0.0.0.0 \
    HOME=/tmp \
    PNPM_HOME=/pnpm \
    PATH="/pnpm:$PATH"
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate \
    && apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 inkprep \
    && useradd --system --uid 10001 --gid inkprep --home-dir /app --shell /usr/sbin/nologin inkprep

COPY --from=deps /app/node_modules ./node_modules
COPY package.json pnpm-lock.yaml tsconfig.json ./
COPY server ./server
COPY shared ./shared
COPY skills ./skills

USER inkprep
EXPOSE 3410
# Health probing is configured per service in compose (API only), so the worker
# container does not inherit an HTTP probe against the API port.

# API and worker share this image; compose overrides the command for the worker.
CMD ["pnpm", "exec", "tsx", "server/index.ts"]
