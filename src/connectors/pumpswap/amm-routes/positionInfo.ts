import { lpMintPda } from '@pump-fun/pump-swap-sdk';
import { PublicKey } from '@solana/web3.js';
import { FastifyPluginAsync } from 'fastify';

import { Solana } from '../../../chains/solana/solana';
import { PositionInfo, PositionInfoSchema, GetPositionInfoRequestType } from '../../../schemas/amm-schema';
import { logger } from '../../../services/logger';
import { PumpSwap } from '../pumpswap';
import { PumpSwapAmmGetPositionInfoRequest } from '../schemas';

export const positionInfoRoute: FastifyPluginAsync = async (fastify) => {
  fastify.get<{
    Querystring: GetPositionInfoRequestType;
    Reply: PositionInfo;
  }>(
    '/position-info',
    {
      schema: {
        description: 'Get info about a PumpSwap AMM position',
        tags: ['/connector/pumpswap'],
        querystring: PumpSwapAmmGetPositionInfoRequest,
        response: {
          200: PositionInfoSchema,
        },
      },
    },
    async (request) => {
      try {
        const { poolAddress, walletAddress } = request.query;
        const network = request.query.network;

        // Validate wallet address
        try {
          new PublicKey(walletAddress);
        } catch {
          throw fastify.httpErrors.badRequest('Invalid wallet address');
        }

        const pumpSwap = await PumpSwap.getInstance(network);
        const solana = await Solana.getInstance(network);

        // Prepare wallet
        const { wallet, isExternalSigner } = await pumpSwap.prepareWallet(walletAddress);
        const walletPublicKey = isExternalSigner ? (wallet as PublicKey) : (wallet as any).publicKey;

        // Validate pool address
        try {
          new PublicKey(poolAddress);
        } catch {
          throw fastify.httpErrors.badRequest('Invalid pool address');
        }

        // Get pool info
        const poolInfo = await pumpSwap.getPoolInfo(poolAddress);
        if (!poolInfo) {
          throw fastify.httpErrors.notFound('Pool not found');
        }

        // Get pool data
        const pool = await pumpSwap.fetchPool(poolAddress);

        // Get LP mint PDA
        const poolKey = new PublicKey(poolAddress);
        const lpMint = lpMintPda(poolKey);

        // Get user's LP token account
        const lpTokenAccounts = await solana.connection.getTokenAccountsByOwner(walletPublicKey, {
          mint: lpMint,
        });

        let lpTokenAmount = 0;
        let baseTokenAmount = 0;
        let quoteTokenAmount = 0;

        if (lpTokenAccounts.value.length > 0) {
          const lpTokenAccount = lpTokenAccounts.value[0].pubkey;
          const accountInfo = await solana.connection.getTokenAccountBalance(lpTokenAccount);
          lpTokenAmount = accountInfo.value.uiAmount || 0;

          if (lpTokenAmount > 0) {
            // Get total LP supply
            const lpMintInfo = await solana.connection.getTokenSupply(lpMint);
            const totalLpSupply = lpMintInfo.value.uiAmount || 0;

            if (totalLpSupply > 0) {
              const lpShare = lpTokenAmount / totalLpSupply;
              baseTokenAmount = poolInfo.baseTokenAmount * lpShare;
              quoteTokenAmount = poolInfo.quoteTokenAmount * lpShare;
            }
          }
        }

        return {
          poolAddress,
          walletAddress,
          baseTokenAddress: poolInfo.baseTokenAddress,
          quoteTokenAddress: poolInfo.quoteTokenAddress,
          lpTokenAmount,
          baseTokenAmount,
          quoteTokenAmount,
          price: poolInfo.price,
        };
      } catch (e) {
        logger.error(e);
        if (e.statusCode) throw e;
        throw fastify.httpErrors.internalServerError('Failed to fetch position info');
      }
    },
  );
};

export default positionInfoRoute;
