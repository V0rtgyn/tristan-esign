FROM node:20.20.2-bookworm AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM node:20.20.2-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server.js ./
COPY lib ./lib
COPY public ./public
RUN mkdir -p /app/data/tmp-uploads && chown -R node:node /app
USER node
ENV PORT=3000 DATA_DIR=/app/data UPLOAD_TMP_DIR=/app/data/tmp-uploads
EXPOSE 3000
VOLUME ["/app/data"]
CMD ["node", "server.js"]
