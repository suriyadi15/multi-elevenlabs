# Dockerfile — stateless proxy, keys injected at runtime
FROM oven/bun:1-alpine AS build
WORKDIR /app
COPY package.json tsconfig.json ./
COPY src ./src
RUN bun build src/index.ts --compile --minify --outfile /app/mel

FROM alpine:3.20
RUN apk add --no-cache libstdc++ libgcc
COPY --from=build /app/mel /usr/local/bin/mel
ENV MEL_HOST=0.0.0.0 MEL_PORT=8787
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8787/health >/dev/null || exit 1
ENTRYPOINT ["mel"]
CMD ["serve"]
