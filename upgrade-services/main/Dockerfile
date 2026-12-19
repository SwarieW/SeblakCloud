FROM node:22-alpine
WORKDIR /app/main
COPY main/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY shared /app/shared
COPY main/ ./
USER node
CMD ["node","server.js"]
