# syntax=docker/dockerfile:1

# ============================================================
# Multi-stage image (plan Step 5.1):
#   stage 1 — Angular production build
#   stage 2 — TypeScript API build (tsc)
#   stage 3 — runtime: Node + Python venv for the worker
# Default CMD runs the Node API (serves the SPA + /api).
# The worker uses the same image with `python -m worker.main`.
# ============================================================

# ---- Stage 1: frontend build --------------------------------
FROM node:20-slim AS frontend-build
WORKDIR /build/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
# Output: /build/frontend/dist/frontend/browser
RUN npm run build

# ---- Stage 2: API build -------------------------------------
FROM node:20-slim AS api-build
WORKDIR /build/backend/api
COPY backend/api/package.json backend/api/package-lock.json ./
RUN npm ci
COPY backend/api/ ./
# Output: /build/backend/api/dist
RUN npx tsc

# ---- Stage 3: runtime ---------------------------------------
FROM node:20-slim AS runtime
ENV NODE_ENV=production
ENV PYTHONUTF8=1

# Python 3 + venv support for the worker
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Python worker dependencies (cached until requirements change)
COPY worker/requirements.txt /app/worker/requirements.txt
RUN python3 -m venv /app/venv \
    && /app/venv/bin/pip install --no-cache-dir --retries 5 --timeout 120 -r /app/worker/requirements.txt
ENV PATH="/app/venv/bin:${PATH}"

# Node API production dependencies (cached until lockfile changes)
COPY backend/api/package.json backend/api/package-lock.json /app/backend/api/
RUN cd /app/backend/api && npm ci --omit=dev

# Built artifacts and sources
COPY --from=api-build /build/backend/api/dist /app/backend/api/dist
COPY --from=frontend-build /build/frontend/dist /app/frontend/dist
COPY worker/ /app/worker/

# Non-root user
RUN useradd --create-home appuser \
    && chown -R appuser:appuser /app
USER appuser

EXPOSE 3000
CMD ["node", "backend/api/dist/server.js"]
