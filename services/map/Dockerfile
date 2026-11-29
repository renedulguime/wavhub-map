# WAVHub Map server (tiles + styles + search + web app). Fits Railway's free plan (0.5 GB RAM).
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/app/data \
    USER_DATA_DIR=/app/userdata \
    PORT=8080

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public

# Map data (tiles, search index, fonts) is baked into the image so the container needs no volume.
# DATA_BASE_URL is a Railway service variable; data-version.txt changes after every weekly data
# build, which invalidates this layer and pulls the fresh data.
ARG DATA_BASE_URL
ENV DATA_BASE_URL=${DATA_BASE_URL}
COPY data-version.txt ./
RUN if [ -n "$DATA_BASE_URL" ]; then node --disable-warning=ExperimentalWarning src/fetch-data.js; \
    else echo "DATA_BASE_URL not set at build time - data will be downloaded at startup"; fi

EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "--max-old-space-size=256", "src/server.js"]
