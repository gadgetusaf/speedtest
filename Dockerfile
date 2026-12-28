# The build stages run on this machine's own processor and cross-compile.
FROM --platform=$BUILDPLATFORM node:24-slim AS web
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json vite.config.ts ./
COPY engine engine
COPY web web
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.27 AS server
ARG TARGETOS TARGETARCH
WORKDIR /src
COPY server .
COPY --from=web /src/server/static static
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /speedtest .

# Only the program: no shell, no packages to keep patched, and not run as root.
FROM scratch
COPY --from=server /speedtest /speedtest
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD ["/speedtest", "-health=http://127.0.0.1:8080/healthz"]
ENTRYPOINT ["/speedtest", "-addr=:8080"]
