FROM node:22-alpine
WORKDIR /app/auth
COPY auth/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY shared /app/shared
COPY auth/ ./
USER node
CMD ["node","server.js"]
