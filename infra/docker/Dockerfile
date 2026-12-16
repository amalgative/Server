# Generic image for the cloud apps. Build with --build-arg APP=cloud-control-plane
# or APP=cloud-session-server. Runs TypeScript directly on Node 22 (type stripping).
FROM node:22-slim
WORKDIR /app

ARG APP
ENV APP=${APP}

COPY package.json package-lock.json* ./
COPY packages ./packages
COPY apps ./apps

# Install workspace deps. For the session-server's REAL cloud path also add the
# optional drivers: RUN npm i -w apps/cloud-session-server pg ioredis @aws-sdk/client-s3
RUN npm install --omit=dev

EXPOSE 8080 8790
CMD ["sh", "-c", "node apps/$APP/src/server.ts"]
