FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS build
ARG TARGETARCH
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 GOARCH=$TARGETARCH go build -p 6 -ldflags="-s -w" -o /scraper .

FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation && rm -rf /var/lib/apt/lists/* \
  && useradd -m scraper
COPY --from=build /scraper /scraper
COPY --chmod=644 NOTICE /NOTICE
USER scraper
EXPOSE 8080
ENTRYPOINT ["/scraper"]
