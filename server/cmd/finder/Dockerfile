# The problem finder for Linux home servers. Build it from the project's folder:
#   docker build -f server/cmd/finder/Dockerfile .
FROM --platform=$BUILDPLATFORM node:24-slim AS web
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY engine engine
COPY web web
RUN npm run build:home

FROM --platform=$BUILDPLATFORM golang:1.27 AS build
ARG TARGETOS TARGETARCH TARGETVARIANT
WORKDIR /src
COPY server/go.mod ./
COPY server/version version
COPY server/cmd/finder cmd/finder
# The page for tests at home, and nothing left over from an older build.
RUN rm -rf cmd/finder/home
COPY --from=web /src/server/cmd/finder/home cmd/finder/home
RUN grep -q '<title>Test at home</title>' cmd/finder/home/index.html
# Which version this is, as in the other Dockerfile. Late, so that the steps above are kept.
ARG COMMIT COMMIT_DATE
# With its own list of time zones, so that TZ works.
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH GOARM=${TARGETVARIANT#v} go build -tags timetzdata -trimpath -ldflags="-s -w -X speedtest/version.Commit=$COMMIT -X speedtest/version.Date=$COMMIT_DATE" -o /finder ./cmd/finder

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /finder /finder
ENV FINDER_DIR=/data
VOLUME /data
ENTRYPOINT ["/finder"]
CMD ["run"]
