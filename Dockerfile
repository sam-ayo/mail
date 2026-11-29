# node:24-alpine, pinned by digest so the tag cannot change the image with no review.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS base
RUN corepack enable

FROM base AS development-dependencies-env
COPY . /app
WORKDIR /app
RUN pnpm install --frozen-lockfile

FROM base AS production-dependencies-env
COPY ./package.json pnpm-lock.yaml pnpm-workspace.yaml /app/
COPY ./patches /app/patches
WORKDIR /app
RUN pnpm install --frozen-lockfile --prod

FROM base AS build-env
COPY . /app/
COPY --from=development-dependencies-env /app/node_modules /app/node_modules
WORKDIR /app
# mcp-use loads the built MCP server to check it, and env.server.ts needs these
# values when it loads. The build connects to nothing. The real values are runtime secrets.
RUN DATABASE_URL=postgresql://build:build@localhost/build SESSION_SECRET=build ENCRYPTION_KEY=build pnpm run build

FROM base
COPY ./package.json pnpm-lock.yaml /app/
COPY --from=production-dependencies-env /app/node_modules /app/node_modules
COPY --from=build-env /app/build /app/build
WORKDIR /app
ENV NODE_ENV=production
# The server does not run as root. The image has the user "node", and the app writes no files.
USER node
# Start the server directly. "pnpm run start" makes corepack download pnpm at each start.
CMD ["node_modules/.bin/react-router-serve", "build/server/index.js"]
