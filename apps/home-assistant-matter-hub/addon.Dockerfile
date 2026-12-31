ARG NODE_VERSION="22"

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS nodebuild

RUN mkdir /install
COPY package.tgz /install/package.tgz
# Install inside a wrapper project in the build stage with --ignore-scripts so
# transitive overrides apply, lifecycle scripts never run, and npm/npx/corepack
# never enter any layer of the final runtime image.
RUN printf '%s\n' \
      '{' \
      '  "name": "hamh-wrapper",' \
      '  "version": "0.0.0",' \
      '  "private": true,' \
      '  "dependencies": {' \
      '    "home-assistant-matter-hub": "file:/install/package.tgz"' \
      '  },' \
      '  "overrides": {' \
      '    "minimatch": "9.0.7",' \
      '    "path-to-regexp": "^8.4.0",' \
      '    "glob": "^13.0.0"' \
      '  }' \
      '}' > /install/package.json \
 && cd /install \
 && npm install --omit=dev --ignore-scripts --no-audit --no-fund \
 && rm -rf /install/package.tgz /root/.npm

FROM ghcr.io/hassio-addons/base:22.0.0@sha256:126144576d12ebb4482d79095dd04065d506a51e35059237d01d6ce76991575b

# Install Node.js runtime deps and su-exec for privilege drop (no npm/npx/corepack)
RUN apk add --no-cache libstdc++ bash su-exec \
 && addgroup -g 10001 -S hamh \
 && adduser -u 10001 -S -D -H -h /config/data -s /sbin/nologin -G hamh hamh

COPY --from=nodebuild /usr/local/bin/node /usr/local/bin/node
COPY --from=nodebuild /install /install
RUN ln -s /install/node_modules/.bin/home-assistant-matter-hub /usr/local/bin/home-assistant-matter-hub

ENV SUPERVISOR_TOKEN=""
VOLUME /config

COPY addon.docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod 0755 /docker-entrypoint.sh
# Verify bashio functions exist, non-root node runs, and npm/npx/corepack are absent
RUN bash -c 'source /usr/lib/bashio/bashio.sh; \
    for name in $(grep -oE "bashio::[a-z0-9_.]*[a-z0-9_]" /docker-entrypoint.sh | sort -u); do \
      declare -F "$name" > /dev/null || { echo "$name is not in the base image" >&2; exit 1; }; \
    done' \
 && su-exec hamh:hamh /usr/local/bin/node --version \
 && ! command -v npm && ! command -v npx && ! command -v corepack

ARG PACKAGE_VERSION="unknown"
ENV APP_VERSION="${PACKAGE_VERSION}"
LABEL \
  io.hass.version="$PACKAGE_VERSION" \
  io.hass.type="addon" \
  io.hass.arch="aarch64|amd64" \
  org.opencontainers.image.source="https://github.com/rax85/home-assistant-matter-hub"

CMD ["/docker-entrypoint.sh"]
