# ---------------------------------------------------------------------------
# VPS worker image — the long-running queue drainer (src/worker/index.ts).
#
# Same queue + codebase as the Vercel worker, but NO 60s ceiling: proxy
# downloads and OpenRouter video analysis (Qwen on full-length clips) can take
# 60s+, which the Vercel Hobby plan kills. This container runs the identical
# claim->process->complete/fail cycle against the same MediaJob table.
#
# Two DB modes (see worker/.env.example + docs/cloudflare-migration.md §5):
#   Postgres mode (pre-cutover):  DATABASE_URL (+ DIRECT_URL).
#   D1 mode (post-cutover):       DB_DIALECT=sqlite + D1_ACCOUNT_ID /
#     D1_DATABASE_ID / D1_API_TOKEN — DATABASE_URL not required, ignored.
#     D1 is single-writer: WORKER_IDLE_MS defaults to 10000 there (vs 3000 on
#     Postgres) and both recovery sweeps are throttled to
#     WORKER_RECLAIM_INTERVAL_MS (default 5 min, staggered per container).
#
# Build:   docker build -t slashloop-worker -f worker/Dockerfile .
# Run:     docker run --env-file worker/.env.worker slashloop-worker
#          (or compose/systemd; WORKER_IDLE_MS controls the poll interval)
# ---------------------------------------------------------------------------

# The repo runs on Bun; use the official slim image with the lockfile.
FROM oven/bun:1.2-slim

WORKDIR /app

# Prisma's query engine needs OpenSSL at runtime; the slim image doesn't ship it.
# ffmpeg/ffprobe: tools-video shrinks the MP4 to 16 kHz mono audio before Whisper (src/worker/tools-video.ts).
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates ffmpeg && rm -rf /var/lib/apt/lists/*

# Install deps first for layer caching (bun.lock drives the install).
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# Prisma needs its schema + the generated client before the worker can import
# src/db.ts. This is the ONLY generate that produces the Linux engine: the
# postinstall above runs before prisma/ is copied, so it no-ops, and the
# committed src/generated/sqlite carries no libquery_engine-*.so.node. A
# swallowed failure here shipped an image whose every D1 query threw "could
# not locate the Query Engine for runtime debian-openssl-3.0.x" (SLA-1932), so
# it retries once and then fails the build instead.
COPY prisma ./prisma
RUN bun run db:generate || (sleep 10 && bun run db:generate)

# The whole source tree (the worker imports across src/ and lib/).
COPY . .

# COPY merges, so the engine generated above must survive it. Fail the build
# (nothing is pushed) rather than ship a worker that cannot query D1.
RUN test -f src/generated/sqlite/libquery_engine-debian-openssl-3.0.x.so.node \
  || { echo "missing Prisma query engine in src/generated/sqlite" >&2; exit 1; }

# Lay down the runtime .env AT BUILD TIME. The CI workflow assembles it from
# GitHub variables + secrets and writes it to .worker-env in the build context
# (NOT a BuildKit secret — the docker-container builder can't see the runner's
# filesystem, so secret-files don't reach the build). Bun auto-loads /app/.env
# at startup. Local builds without .worker-env get a placeholder .env.
RUN if [ -f .worker-env ]; then \
      mv .worker-env /app/.env && \
      echo "# .env baked in at build time from GitHub variables+secrets" >> /app/.env; \
    else \
      echo "# runtime env: CI writes .worker-env into the build context" > /app/.env; \
    fi

# The queue drainer. No server — it self-polls the MediaJob table.
#
# Deploy with a stop grace period long enough for one in-flight job: SIGTERM
# only sets a flag the loop checks BETWEEN jobs, and a batched refresh is a
# ~170s scrape plus fan-out across up to 10 sources. `stop_grace_period: 300s`
# in compose (or --stop-timeout 300). The default 10s SIGKILLs a batch that has
# already been billed. See docs/apify-multi-tenant-batching-plan.md §13.3.
STOPSIGNAL SIGTERM
CMD ["bun", "run", "worker"]
