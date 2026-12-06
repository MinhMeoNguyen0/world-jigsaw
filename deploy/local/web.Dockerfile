FROM node:26.13.0-alpine AS build
WORKDIR /src
RUN npm install --global pnpm@12.18.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/generator/package.json packages/generator/package.json
COPY packages/rules/package.json packages/rules/package.json
RUN pnpm install --frozen-lockfile --network-concurrency=4
COPY apps/web apps/web
COPY packages packages
RUN pnpm build

FROM nginx:1.27-alpine
# One event-driven worker serves the loopback preview even on a many-core host.
RUN sed -i -E 's/^worker_processes[[:space:]]+auto;/worker_processes 1;/' /etc/nginx/nginx.conf \
    && grep -qx 'worker_processes 1;' /etc/nginx/nginx.conf
COPY deploy/local/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/apps/web/dist /usr/share/nginx/html
