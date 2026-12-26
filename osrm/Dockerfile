# The route server with the map data inside. The data is prepared before (prepare.sh), so this build needs no memory.
# Build: docker build --build-arg OSRM_IMAGE=... --build-context data=<prepared dir> osrm
ARG OSRM_IMAGE=osrm/osrm-backend:v5.25.0
FROM ${OSRM_IMAGE}
COPY --from=data / /data/
COPY start.sh healthcheck.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/start.sh /usr/local/bin/healthcheck.sh
ENV PORT=5000
EXPOSE 5000
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s CMD ["healthcheck.sh"]
ENTRYPOINT []
CMD ["start.sh"]
