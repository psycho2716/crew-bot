import { fileURLToPath } from 'node:url';
import { env } from '../env.js';
import { makeDocker } from './docker-core.js';

/**
 * The server's own Docker backend: local Bot computers in Docker on the machine running the server.
 * The code lives in docker-core.ts so the desktop app's Computer Host can run the same thing on a PC
 * (see box/host.ts for how calls choose between the two).
 */

export { DOCKER_PREFIX, DockerError, boxNameFor, isDockerId } from './docker-core.js';

/** Ubuntu 24.04 desktop (docker/desktop). Bump the tag when the Dockerfile changes so computers get rebuilt. */
export const DOCKER_IMAGE = process.env.TEAMMATES_DOCKER_IMAGE ?? 'teammates-desktop:3';

const local = makeDocker({
  image: DOCKER_IMAGE,
  buildDir: () => fileURLToPath(new URL('../../../docker/desktop', import.meta.url)),
  resolution: env.orgoResolution,
  ramGb: env.orgoRamGb,
  cpu: env.orgoCpu,
});

export const { dockerBox, dockerStatus, ensureImage, catFile, upgradeStaleBoxes } = local;
