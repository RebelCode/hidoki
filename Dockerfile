ARG NODE_IMAGE=node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5

FROM ${NODE_IMAGE} AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
COPY sdk/package.json sdk/
RUN npm ci
COPY web/index.html web/sw.js web/tsconfig.json web/vite.config.ts web/
COPY web/public web/public
COPY web/src web/src
RUN npm run build -w web

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
COPY sdk/package.json sdk/
RUN npm ci --omit=dev -w server

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.title="Hidoki" \
      org.opencontainers.image.description="Self-hosted team communication built around threads" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.vendor="RebelCode"
ENV NODE_ENV=production HIDOKI_DATA_DIR=/data HIDOKI_PORT=8080
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY package.json ./
COPY server/package.json server/
COPY server/src server/src
COPY docs/llms.txt docs/llms.txt
COPY docs/api docs/api
COPY scripts/hidoki-backup.mjs scripts/hidoki-backup.mjs
COPY --from=web /app/web/dist web/dist
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.HIDOKI_PORT+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server/src/index.ts"]