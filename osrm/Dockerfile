# Self-hosted OSRM for Pharos: two foot graphs behind one port.
#   /route/v1/foot/...        shortest mapped footpath (foot-distance.lua)
#   /smooth/route/v1/foot/... fewest/gentlest turns    (foot-smooth.lua)
#
# Graphs are prebuilt locally (see osrm/README.md) and baked into the image,
# so the Fly machine only runs the routers -- no extract at boot.
#
# Build + deploy:
#   cd osrm && fly deploy
FROM ghcr.io/project-osrm/osrm-backend:latest

RUN apt-get update && apt-get install -y --no-install-recommends nginx \
  && rm -rf /var/lib/apt/lists/*

COPY data/ /data/
COPY data-smooth/ /data-smooth/
COPY nginx.conf /etc/nginx/nginx.conf
COPY start.sh /start.sh
RUN chmod +x /start.sh

EXPOSE 8080
ENTRYPOINT ["/bin/bash", "/start.sh"]
