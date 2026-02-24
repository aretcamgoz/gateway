/**
 * Unified pool price fetcher for all connectors.
 * Routes to the correct connector's poolInfo method and extracts price data.
 */

import { connectorsConfig } from '../config/routes/getConnectors';
import { logger } from '../services/logger';
import { PoolPrice } from '../services/price-cache';

import { Pool } from './types';

function getConnectorChain(connector: string): 'solana' | 'ethereum' | null {
  const config = connectorsConfig.find((c) => c.name === connector);
  if (!config) {
    return null;
  }
  return config.chain as 'solana' | 'ethereum';
}

interface PriceResult {
  price: number;
  baseTokenAmount: number;
  quoteTokenAmount: number;
}

/**
 * Fetch the current price for a single pool.
 * Routes to the correct connector based on chain type and pool type.
 */
export async function fetchPoolPrice(connector: string, pool: Pool): Promise<PoolPrice> {
  const chain = getConnectorChain(connector);

  if (!chain) {
    throw new Error(`Unsupported connector: ${connector}`);
  }

  const result =
    chain === 'solana' ? await fetchSolanaPoolPrice(connector, pool) : await fetchEthereumPoolPrice(connector, pool);

  return {
    address: pool.address,
    connector,
    network: pool.network,
    type: pool.type,
    baseSymbol: pool.baseSymbol,
    quoteSymbol: pool.quoteSymbol,
    price: result.price,
    baseTokenAmount: result.baseTokenAmount,
    quoteTokenAmount: result.quoteTokenAmount,
    timestamp: Date.now(),
  };
}

async function fetchSolanaPoolPrice(connector: string, pool: Pool): Promise<PriceResult> {
  const connectorModule = await import(`../connectors/${connector}/${connector}`);
  const ConnectorClass = Object.values(connectorModule).find(
    (exp: any) => exp.getInstance && typeof exp.getInstance === 'function',
  ) as any;

  if (!ConnectorClass) {
    throw new Error(`Connector class not found for: ${connector}`);
  }

  const instance = await ConnectorClass.getInstance(pool.network);
  let poolInfo: any;

  if (pool.type === 'clmm') {
    poolInfo = instance.getClmmPoolInfo
      ? await instance.getClmmPoolInfo(pool.address)
      : instance.getPoolInfo
        ? await instance.getPoolInfo(pool.address)
        : null;

    if (!poolInfo) {
      throw new Error(`Connector ${connector} does not support CLMM pool info`);
    }
  } else {
    if (instance.getAmmPoolInfo) {
      poolInfo = await instance.getAmmPoolInfo(pool.address);
    } else if (instance.getPoolInfo) {
      poolInfo = await instance.getPoolInfo(pool.address);
    } else {
      throw new Error(`Connector ${connector} does not support AMM pool info`);
    }
  }

  if (!poolInfo) {
    throw new Error(`Pool not found: ${pool.address}`);
  }

  return {
    price: poolInfo.price,
    baseTokenAmount: poolInfo.baseTokenAmount,
    quoteTokenAmount: poolInfo.quoteTokenAmount,
  };
}

async function fetchEthereumPoolPrice(connector: string, pool: Pool): Promise<PriceResult> {
  const connectorModule = await import(`../connectors/${connector}/${connector}`);
  const ConnectorClass = Object.values(connectorModule).find(
    (exp: any) => exp.getInstance && typeof exp.getInstance === 'function',
  ) as any;

  if (!ConnectorClass) {
    throw new Error(`Connector class not found for: ${connector}`);
  }

  const instance = await ConnectorClass.getInstance(pool.network);

  if (pool.type === 'clmm') {
    return fetchEthereumV3Price(connector, instance, pool);
  }

  return fetchEthereumV2Price(instance, pool);
}

async function fetchEthereumV3Price(_connector: string, connectorInstance: any, pool: Pool): Promise<PriceResult> {
  // Get token objects from pool's stored token addresses
  const baseToken = await connectorInstance.getToken(pool.baseTokenAddress);
  const quoteToken = await connectorInstance.getToken(pool.quoteTokenAddress);

  if (!baseToken || !quoteToken) {
    throw new Error('Token information not found for pool');
  }

  // Get V3 pool directly (no fastify dependency)
  const v3Pool = await connectorInstance.getV3Pool(baseToken, quoteToken, undefined, pool.address);

  if (!v3Pool) {
    throw new Error(`V3 Pool not found: ${pool.address}`);
  }

  // Determine token ordering and price
  const isBaseToken0 = baseToken.address.toLowerCase() === v3Pool.token0.address.toLowerCase();
  const price0 = parseFloat(v3Pool.token0Price.toSignificant(15));
  const price1 = parseFloat(v3Pool.token1Price.toSignificant(15));
  const price = isBaseToken0 ? price0 : price1;

  // V3 concentrated liquidity doesn't have simple reserve amounts like V2.
  // The liquidity parameter (L) is not directly convertible to token amounts
  // without complex tick-range math. We return 0 for these fields.
  return {
    price,
    baseTokenAmount: 0,
    quoteTokenAmount: 0,
  };
}

async function fetchEthereumV2Price(connectorInstance: any, pool: Pool): Promise<PriceResult> {
  // Get token objects from pool's stored token addresses
  const baseToken = await connectorInstance.getToken(pool.baseTokenAddress);
  const quoteToken = await connectorInstance.getToken(pool.quoteTokenAddress);

  if (!baseToken || !quoteToken) {
    throw new Error('Token information not found for pool');
  }

  const v2Pool = await connectorInstance.getV2Pool(baseToken, quoteToken, pool.address);

  if (!v2Pool) {
    throw new Error(`V2 Pool not found: ${pool.address}`);
  }

  // Map on-chain reserves to base/quote (token0 may not be the base token)
  const isBaseToken0 = v2Pool.token0.address.toLowerCase() === pool.baseTokenAddress.toLowerCase();
  const baseReserve = isBaseToken0 ? v2Pool.reserve0 : v2Pool.reserve1;
  const quoteReserve = isBaseToken0 ? v2Pool.reserve1 : v2Pool.reserve0;
  const baseTokenAmount = parseFloat(baseReserve.toSignificant(15));
  const quoteTokenAmount = parseFloat(quoteReserve.toSignificant(15));
  const price = quoteTokenAmount / baseTokenAmount;

  return { price, baseTokenAmount, quoteTokenAmount };
}

/**
 * Fetch prices for multiple pools with concurrency control.
 * Processes pools in batches to avoid overwhelming RPC providers.
 */
export async function fetchPoolPricesBatch(
  pools: { connector: string; pool: Pool }[],
  batchSize: number = 5,
  delayMs: number = 100,
): Promise<{
  prices: PoolPrice[];
  errors: { address: string; connector: string; error: string }[];
}> {
  const prices: PoolPrice[] = [];
  const errors: { address: string; connector: string; error: string }[] = [];

  for (let i = 0; i < pools.length; i += batchSize) {
    const batch = pools.slice(i, i + batchSize);

    const results = await Promise.allSettled(batch.map(({ connector, pool }) => fetchPoolPrice(connector, pool)));

    for (let j = 0; j < results.length; j++) {
      const result = results[j];
      const { connector, pool } = batch[j];

      if (result.status === 'fulfilled') {
        prices.push(result.value);
      } else {
        const errorMsg = result.reason?.message || 'Unknown error';
        logger.debug(`Failed to fetch price for ${pool.address} (${connector}): ${errorMsg}`);
        errors.push({
          address: pool.address,
          connector,
          error: errorMsg,
        });
      }
    }

    // Small delay between batches to avoid rate limiting
    if (i + batchSize < pools.length) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  return { prices, errors };
}
