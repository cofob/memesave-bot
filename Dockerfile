# The build context contains the unpacked release files under amd64/ and arm64/.
FROM node:26-trixie-slim
ARG TARGETARCH
RUN apt-get update -qq \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data \
 && chown 10001:10001 /data
WORKDIR /app
COPY ${TARGETARCH}/ /app/
RUN chmod 0755 /app
ENV STATE_DIR=/data HOST=0.0.0.0 PORT=8080
USER 10001:10001
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["node", "dist/native.mjs"]
CMD ["serve"]
