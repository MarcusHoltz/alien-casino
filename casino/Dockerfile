FROM node:24-alpine

WORKDIR /app
COPY . .

USER node
EXPOSE 8910
ENV HOST=0.0.0.0 PORT=8910

CMD ["node", "server/server.mjs"]
