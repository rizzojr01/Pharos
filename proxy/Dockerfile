FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.mjs prompt.mjs ./
EXPOSE 8080
CMD ["node", "server.mjs"]
