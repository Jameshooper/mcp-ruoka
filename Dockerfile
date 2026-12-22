FROM oven/bun:1-debian AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .

FROM oven/bun:1-debian
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/src ./src
COPY --from=build /app/logo.png ./
# The photo cleaner (src/photos) is Python with OpenCV, each package checked against its hash
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/photos \
 && /opt/photos/bin/pip install --no-cache-dir --only-binary :all: --require-hashes -r src/photos/requirements.txt
ENV RUOKA_PYTHON=/opt/photos/bin/python
RUN bunx playwright install --with-deps chromium
EXPOSE 3001
CMD ["bun", "run", "src/index.ts"]
