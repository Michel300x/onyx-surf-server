FROM node:24-alpine

ENV NODE_ENV=production
ENV PORT=8080

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.js ./

USER node
EXPOSE 8080

CMD ["node", "server.js"]
