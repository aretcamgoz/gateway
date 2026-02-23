import sensible from '@fastify/sensible';
import type { FastifyPluginAsync } from 'fastify';

import { pumpSwapAmmRoutes } from './amm-routes';

const pumpSwapAmmRoutesWrapper: FastifyPluginAsync = async (fastify) => {
  await fastify.register(sensible);

  await fastify.register(async (instance) => {
    instance.addHook('onRoute', (routeOptions) => {
      if (routeOptions.schema && routeOptions.schema.tags) {
        routeOptions.schema.tags = ['/connector/pumpswap'];
      }
    });

    await instance.register(pumpSwapAmmRoutes);
  });
};

export const pumpSwapRoutes = {
  amm: pumpSwapAmmRoutesWrapper,
};
