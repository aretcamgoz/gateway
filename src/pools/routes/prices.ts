import { FastifyPluginAsync } from 'fastify';

import { logger } from '../../services/logger';
import { PoolService } from '../../services/pool-service';
import { PriceCache, PoolPrice } from '../../services/price-cache';
import { fetchPoolPricesBatch } from '../pool-price-helpers';
import { PoolPricesRequestSchema, PoolPricesResponseSchema, PoolPricesRequest } from '../schemas';
import { getSupportedConnectors } from '../types';

export const pricesRoute: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Querystring: PoolPricesRequest }>(
    '/prices',
    {
      schema: {
        description:
          'Fetch current prices for all configured pools. Uses in-memory cache to avoid excessive RPC calls.',
        tags: ['/pools'],
        querystring: PoolPricesRequestSchema,
        response: {
          200: PoolPricesResponseSchema,
        },
      },
    },
    async (request) => {
      const startTime = Date.now();
      const { connector, network, type, maxAge } = request.query;
      const cacheTtl = maxAge ?? 5000;

      const poolService = PoolService.getInstance();
      const priceCache = PriceCache.getInstance();

      // Determine which connectors to query
      const connectors = connector ? [connector] : getSupportedConnectors();

      // Collect all pools across connectors
      const allPoolEntries: { connector: string; pool: any }[] = [];

      for (const conn of connectors) {
        try {
          const pools = await poolService.listPools(conn, network, type as 'amm' | 'clmm' | undefined);
          for (const pool of pools) {
            allPoolEntries.push({ connector: conn, pool });
          }
        } catch (error) {
          logger.debug(`Failed to load pools for connector ${conn}: ${error.message}`);
        }
      }

      if (allPoolEntries.length === 0) {
        return {
          prices: [],
          errors: [],
          cached: 0,
          fetched: 0,
          totalMs: Date.now() - startTime,
        };
      }

      // Separate cached and stale pools
      const cachedPrices: PoolPrice[] = [];
      const stalePools: { connector: string; pool: any }[] = [];

      for (const entry of allPoolEntries) {
        const cached = priceCache.get(entry.connector, entry.pool.address, cacheTtl);
        if (cached) {
          cachedPrices.push(cached);
        } else {
          stalePools.push(entry);
        }
      }

      // Fetch stale pools in batches
      let fetchedPrices: PoolPrice[] = [];
      let errors: { address: string; connector: string; error: string }[] = [];

      if (stalePools.length > 0) {
        const result = await fetchPoolPricesBatch(stalePools);
        fetchedPrices = result.prices;
        errors = result.errors;

        // Update cache with freshly fetched prices
        for (const price of fetchedPrices) {
          priceCache.set(price.connector, price.address, price);
        }
      }

      const allPrices = [...cachedPrices, ...fetchedPrices];

      return {
        prices: allPrices,
        errors,
        cached: cachedPrices.length,
        fetched: fetchedPrices.length,
        totalMs: Date.now() - startTime,
      };
    },
  );
};
