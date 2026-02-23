import { FastifyPluginAsync } from 'fastify';

import { connectorsConfig } from '../../config/routes/getConnectors';
import { CoinGeckoService } from '../../services/coingecko-service';
import { logger } from '../../services/logger';
import { PoolService } from '../../services/pool-service';
import { PriceCache, PoolPrice } from '../../services/price-cache';
import { fetchPoolPricesBatch } from '../pool-price-helpers';
import { PoolPricesRequestSchema, PoolPricesResponseSchema, PoolPricesRequest } from '../schemas';
import { Pool, getSupportedConnectors } from '../types';

/**
 * Build chainNetwork string (e.g. "solana-mainnet-beta") from connector name and network.
 */
function buildChainNetwork(connector: string, network: string): string {
  const config = connectorsConfig.find((c) => c.name === connector);
  if (!config) {
    return '';
  }
  return `${config.chain}-${network}`;
}

/**
 * Fetch priceChange24h from GeckoTerminal for all pools, grouped by chainNetwork.
 * Returns a map of poolAddress (lowercase) -> priceChange24h.
 */
async function fetchPriceChanges(pools: { connector: string; pool: Pool }[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();

  // Group pool addresses by chainNetwork
  const byChainNetwork = new Map<string, string[]>();
  for (const { connector, pool } of pools) {
    const chainNetwork = buildChainNetwork(connector, pool.network);
    if (!chainNetwork) continue;

    const addresses = byChainNetwork.get(chainNetwork) ?? [];
    addresses.push(pool.address);
    byChainNetwork.set(chainNetwork, addresses);
  }

  // Batch-fetch from GeckoTerminal per chainNetwork (in parallel)
  const geckoService = CoinGeckoService.getInstance();
  const fetches = Array.from(byChainNetwork.entries()).map(async ([chainNetwork, addresses]) => {
    try {
      const changes = await geckoService.getMultiPoolPriceChanges(chainNetwork, addresses);
      for (const [addr, change] of changes) {
        result.set(addr, change);
      }
    } catch (error: any) {
      logger.debug(`Failed to fetch price changes for ${chainNetwork}: ${error.message}`);
    }
  });

  await Promise.all(fetches);
  return result;
}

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
      const allPoolEntries: { connector: string; pool: Pool }[] = [];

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
      const stalePools: { connector: string; pool: Pool }[] = [];

      for (const entry of allPoolEntries) {
        const cached = priceCache.get(entry.connector, entry.pool.address, cacheTtl);
        if (cached) {
          cachedPrices.push(cached);
        } else {
          stalePools.push(entry);
        }
      }

      // Fetch connector prices and GeckoTerminal priceChange24h in parallel
      const [batchResult, priceChangeMap] = await Promise.all([
        stalePools.length > 0
          ? fetchPoolPricesBatch(stalePools)
          : Promise.resolve({
              prices: [] as PoolPrice[],
              errors: [] as { address: string; connector: string; error: string }[],
            }),
        fetchPriceChanges(allPoolEntries),
      ]);

      const { prices: fetchedPrices, errors } = batchResult;

      // Enrich fetched prices with priceChange24h and update cache
      const enrichedFetched = fetchedPrices.map((price) => {
        const priceChange = priceChangeMap.get(price.address.toLowerCase());
        const enriched = priceChange !== undefined ? { ...price, priceChange24h: priceChange } : price;
        priceCache.set(enriched.connector, enriched.address, enriched);
        return enriched;
      });

      // Enrich cached prices with fresh priceChange24h (if available)
      const enrichedCached = cachedPrices.map((price) => {
        const priceChange = priceChangeMap.get(price.address.toLowerCase());
        if (priceChange !== undefined) {
          return { ...price, priceChange24h: priceChange };
        }
        return price;
      });

      const allPrices = [...enrichedCached, ...enrichedFetched];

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
