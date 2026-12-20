FROM node:24.24.0-alpine AS frontend-builder
RUN apk upgrade --no-cache && npm install --global npm@12.2.3
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./

# Accept Vite env vars injected by Cloud Build (--build-arg)
ARG VITE_FIREBASE_API_KEY
ARG VITE_FIREBASE_AUTH_DOMAIN
ARG VITE_FIREBASE_PROJECT_ID
ARG VITE_FIREBASE_STORAGE_BUCKET
ARG VITE_FIREBASE_MESSAGING_SENDER_ID
ARG VITE_FIREBASE_APP_ID
ARG VITE_API_BASE_URL
ARG VITE_CONSUMET_API_URL
ARG VITE_TMDB_API_KEY
ARG VITE_TURNSTILE_SITE_KEY
ARG VITE_HLS_PROXY_URL
ARG VITE_GIPHY_API_KEY

ENV VITE_FIREBASE_API_KEY=$VITE_FIREBASE_API_KEY \
    VITE_FIREBASE_AUTH_DOMAIN=$VITE_FIREBASE_AUTH_DOMAIN \
    VITE_FIREBASE_PROJECT_ID=$VITE_FIREBASE_PROJECT_ID \
    VITE_FIREBASE_STORAGE_BUCKET=$VITE_FIREBASE_STORAGE_BUCKET \
    VITE_FIREBASE_MESSAGING_SENDER_ID=$VITE_FIREBASE_MESSAGING_SENDER_ID \
    VITE_FIREBASE_APP_ID=$VITE_FIREBASE_APP_ID \
    VITE_API_BASE_URL=$VITE_API_BASE_URL \
    VITE_CONSUMET_API_URL=$VITE_CONSUMET_API_URL \
    VITE_TMDB_API_KEY=$VITE_TMDB_API_KEY \
    VITE_TURNSTILE_SITE_KEY=$VITE_TURNSTILE_SITE_KEY \
    VITE_HLS_PROXY_URL=$VITE_HLS_PROXY_URL \
    VITE_GIPHY_API_KEY=$VITE_GIPHY_API_KEY

RUN npm run build

FROM node:24.24.0-alpine AS production
RUN apk upgrade --no-cache && npm install --global npm@12.2.3
WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci --omit=dev
# Node bundles OpenSSL; these shared libraries are only needed by OS tooling.
# Keep the CA bundle explicitly before removing apk and its crypto dependencies.
RUN apk upgrade --no-cache \
    && apk add --no-cache ca-certificates-bundle \
    && apk del --purge apk-tools libssl3 libcrypto3 \
    # The runtime starts Node directly; omit npm and its bundled dependencies.
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY server/ ./
WORKDIR /app
COPY --from=frontend-builder /app/frontend/dist ./public
WORKDIR /app/server
ENV PORT=8080
EXPOSE 8080
CMD ["node", "index.js"]
