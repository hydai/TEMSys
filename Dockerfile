FROM node:26.14.0-bookworm AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY LICENSE ./
COPY packages ./packages
COPY apps ./apps
COPY tools ./tools
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:26.14.0-bookworm
WORKDIR /app
COPY --from=builder /app /app
RUN mkdir -p /data && chown node:node /data && git --version
USER node
ENV TEM_DATA=/data TEM_CONTAINER=1 NODE_ENV=production
CMD ["node", "apps/server.ts"]
