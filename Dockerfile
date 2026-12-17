# movera-server: one stateless container. Build: docker build -t movera-server .
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim
ENV NODE_ENV=production
# The deploy sets MOVERA_ENV=staging for the test week; without it the server runs as production.
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY contracts ./contracts
COPY migrations ./migrations
# v0.18.172 (contract.json#preferredAreas.seed): the area rows the boot seed upserts (src/areas/seed.ts).
COPY data/areas ./data/areas
COPY data/car-catalogue ./data/car-catalogue
# v0.18.226 (contract.json#sellerDetails.invoice.pdf): the invoice PDF font (Inter, SIL OFL 1.1; data/fonts/inter/OFL.txt).
COPY data/fonts ./data/fonts
# Map cars on roads: the road files of the service zones and their manifest (file names + sha256).
COPY data/roads ./data/roads
# The nearby cars are put on these roads (src/riders/nearbyRoads). Unset ROADS_DIR on the host to turn the roads off.
ENV ROADS_DIR=/app/data/roads
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
