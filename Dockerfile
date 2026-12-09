# Stage 1: Build the UI and web-standalone
# Runs once on the builder's own architecture: what it produces is plain JS with
# no native modules, so every target platform copies the same files.
FROM --platform=$BUILDPLATFORM node:26-alpine AS build
RUN apk add --no-cache git
RUN mkdir /app
ADD .git /app/.git
ADD ./docs /app/docs
# To fix: Could not resolve "../../electron/package.json" from "src/helpers.ts", we need to include this:
ADD ./packages/electron/package.json /app/packages/electron/package.json
ADD ./packages/ui /app/packages/ui/
ADD ./packages/electron/shared /app/electron/shared/
ADD ./packages/web-standalone /app/web-standalone/
WORKDIR /app/packages/ui
RUN npm ci && npm run build-web-standalone
WORKDIR /app/web-standalone
RUN npm ci

# Stage 2: Copy the necessary files from the build stage and remove unnecessary files
# No RUN in this stage, so a multi-platform build needs no emulation.
FROM node:26-alpine
ENV RESTFOX_INSTALL_KIND=docker
WORKDIR /app/web-standalone
VOLUME /app/data
COPY --from=build /app/electron/shared /app/electron/shared
COPY --from=build /app/web-standalone /app/web-standalone
COPY --from=build /app/packages/ui/dist /app/web-standalone/public
CMD ["npm", "start"]
