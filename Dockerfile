# Build:  docker build -t multi-elevenlabs .
# Run:    docker run --rm -p 127.0.0.1:8790:8790 -e ELEVENLABS_KEYS=sk_a,sk_b multi-elevenlabs
FROM oven/bun:1-alpine AS build
WORKDIR /app
COPY package.json ./
COPY src ./src
RUN bun build --compile --minify src/index.ts --outfile /usr/local/bin/mel

FROM alpine:3.20
# Bun's compiled runtime links against libstdc++/libgcc (musl build)
RUN apk add --no-cache libstdc++ libgcc \
 && adduser -D mel \
 && mkdir -p /home/mel/.config/multi-elevenlabs \
 && chown -R mel:mel /home/mel
COPY --from=build /usr/local/bin/mel /usr/local/bin/mel
USER mel
ENV MEL_HOST=0.0.0.0 \
    MEL_PORT=8790
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8790/health || exit 1
ENTRYPOINT ["mel", "serve"]
