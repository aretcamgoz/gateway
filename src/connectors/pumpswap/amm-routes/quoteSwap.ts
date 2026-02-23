import Decimal from 'decimal.js';
import { FastifyPluginAsync } from 'fastify';

import { Solana } from '../../../chains/solana/solana';
import { QuoteSwapResponseType, QuoteSwapResponse, QuoteSwapRequestType } from '../../../schemas/amm-schema';
import { httpErrors } from '../../../services/error-handler';
import { logger } from '../../../services/logger';
import { PumpSwap } from '../pumpswap';
import { PumpSwapConfig } from '../pumpswap.config';
import { PumpSwapAmmQuoteSwapRequest } from '../schemas';

async function formatSwapQuote(
  network: string,
  poolAddress: string,
  baseToken: string,
  quoteToken: string,
  amount: number,
  side: 'BUY' | 'SELL',
  slippagePct: number = PumpSwapConfig.config.slippagePct,
): Promise<QuoteSwapResponseType> {
  const pumpSwap = await PumpSwap.getInstance(network);

  const quote = await pumpSwap.quoteSwap(poolAddress, baseToken, quoteToken, amount, side, slippagePct);

  const inputToken = quote.inputToken;
  const outputToken = quote.outputToken;

  const estimatedAmountIn = new Decimal(quote.amountIn.toString()).div(10 ** inputToken.decimals).toNumber();
  const estimatedAmountOut = new Decimal(quote.amountOut.toString()).div(10 ** outputToken.decimals).toNumber();
  const minAmountOut = new Decimal(quote.minAmountOut.toString()).div(10 ** outputToken.decimals).toNumber();
  const maxAmountIn = new Decimal(quote.maxAmountIn.toString()).div(10 ** inputToken.decimals).toNumber();

  const price = side === 'SELL' ? estimatedAmountOut / estimatedAmountIn : estimatedAmountIn / estimatedAmountOut;

  const tokenIn = side === 'SELL' ? inputToken.address : inputToken.address;
  const tokenOut = side === 'SELL' ? outputToken.address : outputToken.address;

  const fee = quote.fee / 10 ** inputToken.decimals;

  return {
    poolAddress,
    tokenIn,
    tokenOut,
    amountIn: estimatedAmountIn,
    amountOut: estimatedAmountOut,
    price,
    slippagePct,
    minAmountOut,
    maxAmountIn,
    priceImpactPct: 0, // PumpSwap constant-product AMM doesn't provide price impact
  };
}

export const quoteSwapRoute: FastifyPluginAsync = async (fastify) => {
  fastify.get<{
    Querystring: QuoteSwapRequestType;
    Reply: QuoteSwapResponseType;
  }>(
    '/quote-swap',
    {
      schema: {
        description: 'Get swap quote for PumpSwap AMM',
        tags: ['/connector/pumpswap'],
        querystring: PumpSwapAmmQuoteSwapRequest,
        response: {
          200: QuoteSwapResponse,
        },
      },
    },
    async (request) => {
      try {
        const { network, poolAddress, baseToken, quoteToken, amount, side, slippagePct } = request.query;

        if (!baseToken || !quoteToken || !amount || !side) {
          throw httpErrors.badRequest('baseToken, quoteToken, amount, and side are required');
        }

        let poolAddressToUse = poolAddress;

        if (!poolAddressToUse) {
          const solana = await Solana.getInstance(network);
          const baseTokenInfo = await solana.getToken(baseToken);
          const quoteTokenInfo = await solana.getToken(quoteToken);

          if (!baseTokenInfo || !quoteTokenInfo) {
            throw httpErrors.badRequest(`Token not found: ${!baseTokenInfo ? baseToken : quoteToken}`);
          }

          const { PoolService } = await import('../../../services/pool-service');
          const poolService = PoolService.getInstance();

          const pool = await poolService.getPool(
            'pumpswap',
            network,
            'amm',
            baseTokenInfo.symbol,
            quoteTokenInfo.symbol,
          );

          if (!pool) {
            throw httpErrors.notFound(
              `No AMM pool found for ${baseTokenInfo.symbol}-${quoteTokenInfo.symbol} on PumpSwap`,
            );
          }

          poolAddressToUse = pool.address;
        }

        return await formatSwapQuote(
          network,
          poolAddressToUse,
          baseToken,
          quoteToken,
          amount,
          side as 'BUY' | 'SELL',
          slippagePct,
        );
      } catch (e) {
        logger.error(e);
        if (e.statusCode) throw e;
        if (e.message?.includes('Pool not found')) {
          throw httpErrors.notFound(e.message);
        }
        if (e.message?.includes('Token not found')) {
          throw httpErrors.badRequest(e.message);
        }
        throw httpErrors.internalServerError('Internal server error');
      }
    },
  );
};

export default quoteSwapRoute;

export async function quoteSwap(
  network: string,
  poolAddress: string,
  baseToken: string,
  quoteToken: string,
  amount: number,
  side: 'BUY' | 'SELL',
  slippagePct: number = PumpSwapConfig.config.slippagePct,
): Promise<QuoteSwapResponseType> {
  return await formatSwapQuote(network, poolAddress, baseToken, quoteToken, amount, side, slippagePct);
}
