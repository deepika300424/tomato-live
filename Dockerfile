FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && mkdir -p /data && chown node:node /data
COPY src/ ./src/
COPY scripts/ ./scripts/
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3107 DB_PATH=/data/tomato.db
USER node
EXPOSE 3107
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3107/health').then(r=>process.exit(r.ok?0:1))"]
CMD ["node", "src/server.js"]
