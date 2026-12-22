# Multi-stage image for CallBench's local container workflow.
#
# Targets:
#   runtime - offline CLI (`callbench run` / `replay`) as non-root UID 10001.
#   static  - non-root nginx-unprivileged serving the built dashboard and the
#             run/replay reports, with a /healthz endpoint.
#
# The Python loopback bridge is intentionally not run or published here.

ARG NODE_IMAGE=node:22.22.2-alpine
ARG PYTHON_IMAGE=python:3.12.10-slim-bookworm
ARG STATIC_IMAGE=nginxinc/nginx-unprivileged:1.29-alpine

FROM ${NODE_IMAGE} AS dashboard-build
WORKDIR /build/dashboard
COPY dashboard/package.json dashboard/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY dashboard/index.html dashboard/tsconfig.json dashboard/vite.config.ts ./
COPY dashboard/src ./src
COPY dashboard/public ./public
RUN npm run build

FROM ${PYTHON_IMAGE} AS python-build
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    PYTHONDONTWRITEBYTECODE=1
WORKDIR /build
COPY pyproject.toml README.md LICENSE ./
COPY src ./src
RUN python -m pip wheel --no-deps --wheel-dir /wheels . \
    && python -m venv /opt/venv \
    && /opt/venv/bin/python -m pip install --no-cache-dir --no-index /wheels/callbench-*.whl

FROM ${PYTHON_IMAGE} AS runtime
ENV PATH="/opt/venv/bin:${PATH}" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
RUN groupadd --gid 10001 callbench \
    && useradd --uid 10001 --gid callbench --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin callbench \
    && mkdir -p /artifacts \
    && chown 10001:10001 /artifacts \
    && chmod 0755 /artifacts
COPY --from=python-build /opt/venv /opt/venv
WORKDIR /artifacts
USER 10001:10001
ENTRYPOINT ["callbench"]
CMD ["--help"]

FROM ${STATIC_IMAGE} AS static
USER root
COPY --from=dashboard-build /build/dashboard/dist /usr/share/nginx/html
RUN rm -f /etc/nginx/conf.d/default.conf \
    && mkdir -p /srv/artifacts \
    && chown -R 10001:10001 /usr/share/nginx/html /srv/artifacts \
    && chmod 0755 /srv/artifacts \
    && printf '%s\n' \
        'server {' \
        '    listen 8080;' \
        '    server_name _;' \
        '    root /usr/share/nginx/html;' \
        '    index index.html;' \
        '    server_tokens off;' \
        '    absolute_redirect off;' \
        '' \
        '    add_header Cache-Control "no-cache" always;' \
        '    add_header X-Content-Type-Options "nosniff" always;' \
        '    add_header X-Frame-Options "DENY" always;' \
        '    add_header Referrer-Policy "no-referrer" always;' \
        '' \
        '    location = /healthz {' \
        '        access_log off;' \
        '        default_type text/plain;' \
        '        return 200 "ok";' \
        '    }' \
        '' \
        '    location = /report.html {' \
        '        alias /srv/artifacts/run/report.html;' \
        '    }' \
        '' \
        '    location = /reports/run/report.html {' \
        '        alias /srv/artifacts/run/report.html;' \
        '    }' \
        '' \
        '    location = /reports/replay/report.html {' \
        '        alias /srv/artifacts/replay/report.html;' \
        '    }' \
        '' \
        '    location = /api {' \
        '        return 404;' \
        '    }' \
        '' \
        '    location /api/ {' \
        '        return 404;' \
        '    }' \
        '' \
        '    location /reports/ {' \
        '        return 404;' \
        '    }' \
        '' \
        '    location /assets/ {' \
        '        try_files $uri =404;' \
        '    }' \
        '' \
        '    location /samples/ {' \
        '        try_files $uri =404;' \
        '    }' \
        '' \
        '    location / {' \
        '        try_files $uri $uri/ /index.html;' \
        '    }' \
        '}' \
        > /etc/nginx/conf.d/default.conf
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=5 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["nginx", "-g", "daemon off;"]
