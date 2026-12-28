# syntax=docker/dockerfile:1.7
# Dromedraft: static web app on nginx-unprivileged (non-root, read-only capable).
#
# Build (context = repository root):
#   docker build -f deploy/docker/Dockerfile -t dromedraft:1.0.0 .
#   docker build -f deploy/docker/Dockerfile --target testbed -t dromedraft:1.0.0-testbed .
#
# Targets
#   production (default, last stage)  runtime files only, test/build files 404
#   testbed                           + test.html/reference-test.html/accuracy-bench.html
#                                     + test/ for CI (never deploy)
#
# Runtime configuration (same image for every environment, "build once"):
#   /usr/share/nginx/html/dromedraft.config.json  (bind mount / ConfigMap),
#   e.g. {"drawioUrl": false} to remove "Open in draw.io". Without the file
#   the app hands diagrams over to https://app.diagrams.net on request.
#
# Pinned base images (update deliberately, then rebuild + rescan):
ARG PYTHON_IMAGE=python:3.13.15-alpine3.24@sha256:79e7a9b9ff1cbceff819f856fb374477792a5967759d94df266de7b7b4120e6f
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.30.5-alpine3.24@sha256:4714e0b1b2577eaa1a6131d07c958b67f0eb68e6d0521e90c6e5287db8cf0bc5

# ---------------------------------------------------------------------------
# 1) package: allowlist copy of the runtime files + CSP from the single source
#    (build_release.py --csp, called by render-policy.py for the shipped index.html)
FROM ${PYTHON_IMAGE} AS package
WORKDIR /src
COPY . .
RUN sh deploy/scripts/package-runtime.sh --manifest /out/runtime.sha256 /src /out/html \
 && python3 deploy/scripts/render-policy.py --repo /src \
      --template deploy/nginx/snippets/policy.conf.template \
      --out /out/policy.conf \
 && cmp -s /src/app/index.html /out/html/index.html \
 && mkdir -p /out/testbed/test \
 && cp test/*.html /out/testbed/ \
 && cp -R test/fixtures test/accuracy /out/testbed/test/ \
 && for f in VERSION dromedraft.config.example.json; do cp "app/$f" /out/testbed/; done \
 && find /out -name '.DS_Store' -delete

# ---------------------------------------------------------------------------
# 2) runtime: nginx + configuration + web root (owned by root, read-only for nginx)
FROM ${NGINX_IMAGE} AS runtime
ARG APP_VERSION=unversioned
LABEL org.opencontainers.image.title="Dromedraft" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.description="Turns pictures of diagrams into editable draw.io diagrams, in the browser" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.base.name="nginxinc/nginx-unprivileged:1.30.5-alpine3.24"

ENV NGINX_ENTRYPOINT_QUIET_LOGS=1

USER root
# Security fixes of the pinned Alpine release (e.g. libexpat) without waiting
# for the next upstream image. The promoted artifact is the resulting image
# digest; its SBOM records the exact package versions.
# Unused dynamic modules and tools are removed to shrink the attack surface
# (libgd/tiff/libxslt/geoip/curl; the health check uses busybox wget).
RUN apk upgrade --no-cache \
 && apk del --no-cache nginx-module-geoip nginx-module-image-filter nginx-module-njs \
      nginx-module-xslt curl \
 && rm -rf /usr/share/nginx/html/* /etc/nginx/conf.d/default.conf
COPY deploy/docker/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY deploy/nginx/snippets/site.conf deploy/nginx/snippets/headers.conf \
     deploy/nginx/snippets/nonruntime.conf /etc/nginx/snippets/dromedraft/
COPY --from=package /out/policy.conf /etc/nginx/snippets/dromedraft/policy.conf
COPY --from=package /out/html/ /usr/share/nginx/html/
COPY --from=package /out/runtime.sha256 /usr/share/dromedraft/runtime.sha256
RUN chmod -R a+rX,go-w /usr/share/nginx/html /etc/nginx/snippets \
 && nginx -v
USER 101

EXPOSE 8080
STOPSIGNAL SIGQUIT
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1

# ---------------------------------------------------------------------------
# 3) testbed: CI only. Adds the browser self-tests, relaxes nothing else.
FROM runtime AS testbed
USER root
COPY --from=package /out/testbed/ /usr/share/nginx/html/
COPY deploy/docker/nginx/testbed.conf /etc/nginx/snippets/dromedraft/nonruntime.conf
RUN chmod -R a+rX,go-w /usr/share/nginx/html /etc/nginx/snippets
USER 101

# ---------------------------------------------------------------------------
# 4) production (default target)
FROM runtime AS production
