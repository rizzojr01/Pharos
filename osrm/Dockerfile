# Self-hosted OSRM (foot, distance-true profile) for Pharos.
#
# The routing graph is prebuilt locally (see osrm/README.md) and baked into
# the image, so the Fly machine only runs osrm-routed — no extract at boot.
#
# Build + deploy:
#   cd osrm && fly deploy
FROM ghcr.io/project-osrm/osrm-backend:latest

COPY data/ /data/

EXPOSE 5000
ENTRYPOINT ["osrm-routed"]
CMD ["--algorithm", "mld", "--ip", "0.0.0.0", "--port", "5000", "/data/nyc.osrm"]
