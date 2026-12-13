# Build with the tag sourajitvfx-php:8.3 on every Wings node that will host PHP servers.
# The official PHP 8.3 CLI base supports Linux amd64 and arm64.
FROM php:8.3-cli-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git unzip \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 container \
    && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/container --shell /bin/bash container

COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer

ENV USER=container \
    HOME=/home/container \
    TERM=xterm-256color
WORKDIR /home/container
USER container
STOPSIGNAL SIGINT
CMD ["/bin/bash"]
