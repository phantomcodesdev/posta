# syntax=docker/dockerfile:1.7

FROM node:24-alpine AS base
WORKDIR /app
ENV NODE_ENV=production

# 1. Install all dependencies for Prisma generation & TypeScript build
FROM base AS deps
ENV NODE_ENV=development
COPY package.json package-lock.json ./
RUN npm ci

# 2. Generate Prisma Client and compile TypeScript -> dist/
FROM deps AS builder
COPY tsconfig.json prisma7.config.ts ./
COPY prisma ./prisma
COPY src ./src
RUN npx prisma generate --config prisma7.config.ts && npm run build

# 3. Install production-only dependencies
FROM base AS prod-deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# 4. Minimal non-root production runtime image
FROM base AS production
ENV NODE_ENV=production
ENV PORT=3000

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma7.config.ts ./prisma7.config.ts
COPY package.json ./

RUN chown -R node:node /app
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Direct exec form ensures SIGTERM reaches Node.js immediately for graceful shutdown.
# Override CMD to ["node", "dist/receiver.js"] or ["node", "dist/worker.js"] for split-role deployments.
CMD ["node", "dist/server.js"]
