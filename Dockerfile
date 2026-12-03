FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
COPY scripts/patch-baileys-contact-sync.mjs ./scripts/
# git: Baileys pulls libsignal straight from GitHub.
RUN apk add --no-cache git \
    && npm ci --omit=dev \
    && npm cache clean --force \
    && apk del git

COPY src ./src

# Streamable HTTP at :8000/mcp. MCP_AUTH_TOKEN must be set at runtime.
ENV NODE_ENV=production \
    MCP_HTTP_PORT=8000

EXPOSE 8000

# WhatsApp login and the message database; mount both to survive restarts.
VOLUME ["/app/auth_info", "/app/data"]

# Node runs the TypeScript sources directly (type stripping).
CMD ["node", "src/main.ts"]
