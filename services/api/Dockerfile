# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY services/api/package.json ./services/api/
COPY packages/web-core/package.json ./packages/web-core/
RUN npm ci

COPY packages/web-core ./packages/web-core
COPY services/api ./services/api
# prune drops sharp's musl binary. Reinstall it for this Alpine image.
RUN npm run build -w services/api && npm prune --omit=dev \
  && npm install --no-save --os=linux --libc=musl --cpu=x64 sharp@0.33.5

FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293
WORKDIR /app
ENV NODE_ENV=production
# Checksums pin the exact files; when AWS publishes a new bundle the build fails until they are updated.
ADD --chmod=644 --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
# RDS Proxy presents a certificate from Amazon Trust Services, not the RDS CA, so trust both.
ADD --chmod=644 --checksum=sha256:2c43952ee9e000ff2acc4e2ed0897c0a72ad5fa72c3d934e81741cbd54f05bd1 https://www.amazontrust.com/repository/AmazonRootCA1.pem /etc/ssl/certs/amazon-root-ca1.pem
RUN cat /etc/ssl/certs/rds-global-bundle.pem /etc/ssl/certs/amazon-root-ca1.pem > /etc/ssl/certs/db-ca-bundle.pem \
  && chmod 644 /etc/ssl/certs/db-ca-bundle.pem
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/services/api/dist ./dist
COPY --from=build /app/services/api/migrations ./migrations
COPY --from=build /app/services/api/package.json ./
USER node
EXPOSE 4000
CMD ["node", "dist/server.js"]
