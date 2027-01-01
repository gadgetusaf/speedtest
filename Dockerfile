# The build stages run on this machine's own processor and cross-compile.
FROM --platform=$BUILDPLATFORM node:26-slim AS web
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
# Which version this is: a commit's full number and its date, such as 2027-01-31. Without them it
# calls itself a development build. Down here, as what comes after them is built again for each commit.
ARG COMMIT COMMIT_DATE
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w -X speedtest/version.Commit=$COMMIT -X speedtest/version.Date=$COMMIT_DATE" -o /speedtest .
RUN mkdir -m 700 /empty

# Only the program: no shell, no packages to keep patched, and not run as root.
FROM scratch
COPY --from=server /speedtest /speedtest
# To know the push services by, which bring messages about homes to phones.
COPY --from=server /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
# For all that is kept over a restart. A new volume takes over its owner, who must be the user below.
COPY --from=server --chown=65532:65532 /empty /data
USER 65532:65532
EXPOSE 8080
# "self" finds the port, which -addr can change.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD ["/speedtest", "-health=self"]
ENTRYPOINT ["/speedtest", "-addr=:8080", "-data-dir=/data"]
