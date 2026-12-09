FROM node:22-alpine
WORKDIR /app/gateway
COPY gateway/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY shared /app/shared
COPY gateway/ ./
USER node
CMD ["node","server.js"]
