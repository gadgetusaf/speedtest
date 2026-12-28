# The problem finder for Linux home servers. Build it from the server folder.
FROM --platform=$BUILDPLATFORM golang:1.27 AS build
ARG TARGETOS TARGETARCH TARGETVARIANT
WORKDIR /src
COPY go.mod ./
COPY cmd/finder cmd/finder
# With its own list of time zones, so that TZ works.
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH GOARM=${TARGETVARIANT#v} go build -tags timetzdata -trimpath -ldflags="-s -w" -o /finder ./cmd/finder

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /finder /finder
ENV FINDER_DIR=/data
VOLUME /data
ENTRYPOINT ["/finder"]
CMD ["run"]
