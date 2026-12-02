# Frequency, as an online (internet) server.
#   docker build -t frequency .
#   docker run -p 3000:3000 -v frequency-data:/data frequency
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=3000 \
    PUBLIC_MODE=1 \
    TRUST_PROXY=1 \
    DATA_FILE=/data/state.json

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server ./server
COPY public ./public

# Spaces are saved here. Mount a persistent volume on /data, or they disappear when the
# container is replaced.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "server/index.js"]
