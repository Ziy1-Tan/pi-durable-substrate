FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit
COPY dist ./dist

ENV PI_BRIDGE_PORT=80 \
    NODE_ENV=production

EXPOSE 80
CMD ["node", "/app/dist/src/actor/main.js"]
