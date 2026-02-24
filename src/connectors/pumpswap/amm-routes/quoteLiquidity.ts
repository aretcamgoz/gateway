import BN from 'bn.js';
import { FastifyPluginAsync, FastifyInstance } from 'fastify';

import { Solana } from '../../../chains/solana/solana';
import {
  QuoteLiquidityRequestType,
  QuoteLiquidityResponse,
  QuoteLiquidityResponseType,
} from '../../../schemas/amm-schema';
import { logger } from '../../../services/logger';
import { PumpSwap } from '../pumpswap';
import { PumpSwapConfig } from '../pumpswap.config';
import { PumpSwapAmmQuoteLiquidityRequest } from '../schemas';

export async function quoteLiquidity(
  _fastify: FastifyInstance,
  network: string,
  poolAddress: string,
  baseTokenAmount?: number,
  quoteTokenAmount?: number,
  slippagePct: number = PumpSwapConfig.config.slippagePct,
): Promise<QuoteLiquidityResponseType> {
  try {
    const pumpSwap = await PumpSwap.getInstance(network);

    const pool = await pumpSwap.fetchPool(poolAddress);
    const { baseReserve, quoteReserve } = await pumpSwap.getPoolReserves(pool);

    const { getMintAuto } = await import('../pumpswap');
    const baseMintInfo = await getMintAuto(pumpSwap.solana.connection, pool.baseMint);
    const quoteMintInfo = await getMintAuto(pumpSwap.solana.connection, pool.quoteMint);

    const baseDecimals = baseMintInfo.decimals;
    const quoteDecimals = quoteMintInfo.decimals;

    // Get total LP supply
    const { lpMintPda } = await import('@pump-fun/pump-swap-sdk');
    const { PublicKey } = await import('@solana/web3.js');
    const poolKey = new PublicKey(poolAddress);
    const lpMint = lpMintPda(poolKey);
    const lpMintInfo = await pumpSwap.solana.connection.getTokenSupply(lpMint);
    const totalLpTokens = new BN(lpMintInfo.value.amount);

    // Convert user amounts to raw
    const baseAmountRaw = new BN(Math.floor(baseTokenAmount * 10 ** baseDecimals).toString());
    const quoteAmountRaw = new BN(Math.floor(quoteTokenAmount * 10 ** quoteDecimals).toString());

    // Calculate LP tokens for base input
    // lpForBase = baseAmountRaw * totalLpTokens / baseReserve
    const lpForBase = baseReserve.isZero() ? new BN(0) : baseAmountRaw.mul(totalLpTokens).div(baseReserve);

    // Calculate LP tokens for quote input
    // lpForQuote = quoteAmountRaw * totalLpTokens / quoteReserve
    const lpForQuote = quoteReserve.isZero() ? new BN(0) : quoteAmountRaw.mul(totalLpTokens).div(quoteReserve);

    // Use the smaller LP amount (more constraining side)
    const baseLimited = lpForBase.lte(lpForQuote);
    const slippage = slippagePct / 100;

    if (baseLimited) {
      // Base is the limiting factor
      const requiredQuoteRaw = lpForBase.mul(quoteReserve).div(totalLpTokens);
      const maxQuoteRaw = requiredQuoteRaw.mul(new BN(Math.floor((1 + slippage) * 10000))).div(new BN(10000));

      return {
        baseLimited: true,
        baseTokenAmount,
        quoteTokenAmount: Number(requiredQuoteRaw.toString()) / 10 ** quoteDecimals,
        baseTokenAmountMax: baseTokenAmount,
        quoteTokenAmountMax: Number(maxQuoteRaw.toString()) / 10 ** quoteDecimals,
      };
    } else {
      // Quote is the limiting factor
      const requiredBaseRaw = lpForQuote.mul(baseReserve).div(totalLpTokens);
      const maxBaseRaw = requiredBaseRaw.mul(new BN(Math.floor((1 + slippage) * 10000))).div(new BN(10000));

      return {
        baseLimited: false,
        baseTokenAmount: Number(requiredBaseRaw.toString()) / 10 ** baseDecimals,
        quoteTokenAmount,
        baseTokenAmountMax: Number(maxBaseRaw.toString()) / 10 ** baseDecimals,
        quoteTokenAmountMax: quoteTokenAmount,
      };
    }
  } catch (error) {
    logger.error(error);
    throw error;
  }
}

export const quoteLiquidityRoute: FastifyPluginAsync = async (fastify) => {
  fastify.get<{
    Querystring: QuoteLiquidityRequestType;
    Reply: QuoteLiquidityResponseType | { error: string };
  }>(
    '/quote-liquidity',
    {
      schema: {
        description: 'Quote amounts for a new PumpSwap AMM liquidity position',
        tags: ['/connector/pumpswap'],
        querystring: PumpSwapAmmQuoteLiquidityRequest,
        response: {
          200: QuoteLiquidityResponse,
          500: {
            type: 'object',
            properties: { error: { type: 'string' } },
          },
        },
      },
    },
    async (request) => {
      try {
        const { network = 'mainnet-beta', poolAddress, baseTokenAmount, quoteTokenAmount, slippagePct } = request.query;

        return await quoteLiquidity(fastify, network, poolAddress, baseTokenAmount, quoteTokenAmount, slippagePct);
      } catch (e) {
        logger.error(e);
        if (e.statusCode) throw e;
        throw fastify.httpErrors.internalServerError('Failed to quote position');
      }
    },
  );
};

export default quoteLiquidityRoute;
