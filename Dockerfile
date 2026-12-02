FROM node:22-alpine
WORKDIR /app
COPY server/package.json server/package-lock.json ./server/
RUN cd server && npm ci --omit=dev
COPY server/server.js ./server/
COPY web ./web
ENV NODE_ENV=production PORT=8787 HOST=0.0.0.0 WEB_ROOT=/app/web
EXPOSE 8787
USER node
CMD ["node", "server/server.js"]
