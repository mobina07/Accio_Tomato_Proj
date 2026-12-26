FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
# Node 24 runs TypeScript directly, so there is no build step.
COPY src ./src
COPY db ./db
COPY public ./public
USER node
EXPOSE 3000
CMD ["node", "src/server.ts"]
