FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY worker ./worker
COPY api ./api
COPY scripts ./scripts
COPY .openai/hosting.json ./.openai/hosting.json
RUN node scripts/build.mjs
ENV NODE_ENV=production PORT=3000
USER node
EXPOSE 3000
CMD ["node", "scripts/start.mjs"]
