# Dashboard for a Blackcoin More node: plain Node.js, no npm packages.
FROM node:22-alpine
LABEL org.opencontainers.image.title="Blackcoin More dashboard" \
      org.opencontainers.image.source="https://github.com/cdonnachie/blackcoin-more-ui" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app
COPY server.js geo.js keys.js ./
COPY geo ./geo
COPY public ./public

ENV NODE_ENV=production PORT=3000
USER node
EXPOSE 3000
CMD ["node", "server.js"]
