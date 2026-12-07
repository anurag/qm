ARG APP_RUNTIME_IMAGE=docker.io/library/node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
FROM litestream/litestream:0.3.13@sha256:027eda2a89a86015b9797d2129d4dd447e8953097b4190e1d5a30b73e76d8d58 AS litestream
FROM ${APP_RUNTIME_IMAGE}
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
COPY prepare.sh /opt/qm/
RUN sh /opt/qm/prepare.sh && litestream version
COPY start.mjs sqlite.mjs /opt/qm/
WORKDIR /app
RUN chown -R app:app /app
ENV PORT=8080
EXPOSE 8080
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "/opt/qm/start.mjs"]
