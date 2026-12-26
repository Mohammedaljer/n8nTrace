# =============================================================================
# n8n-trace — Unified Docker Image
# Builds the React frontend and serves it from the Express backend.
# Single container, single port, no NGINX required.
# =============================================================================

# Stage 1: Build frontend
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS frontend-builder
WORKDIR /app

COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY frontend/ .
ENV VITE_DATA_MODE=api
ENV VITE_API_BASE_URL=
RUN npm run build

# Stage 2: Install backend production dependencies
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS backend-deps
WORKDIR /app

ENV npm_config_cache=/tmp/.npm
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && rm -rf /tmp/.npm

# Stage 3: Production (distroless — no shell, minimal attack surface)
FROM gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a195968208e02e7af9713e0941b395b71a0cc861f218991076a73a28533
WORKDIR /app

# Backend dependencies + code
COPY --from=backend-deps /app/node_modules ./node_modules
COPY backend/index.js ./
COPY backend/src ./src
COPY backend/migrations ./migrations
COPY backend/package.json ./

# Frontend build output → served by Express as static files
COPY --from=frontend-builder /app/dist ./public

# Keep the non-root UID explicit for defense in depth and scanner clarity.
USER 65534

EXPOSE 8001

HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=10 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:8001/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["index.js"]
