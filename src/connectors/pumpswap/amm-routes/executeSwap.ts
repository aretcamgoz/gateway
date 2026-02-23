import {
  VersionedTransaction,
  TransactionInstruction,
  TransactionMessage,
  ComputeBudgetProgram,
} from '@solana/web3.js';
import { FastifyPluginAsync } from 'fastify';

import { Solana } from '../../../chains/solana/solana';
import { ExecuteSwapResponse, ExecuteSwapResponseType, ExecuteSwapRequestType } from '../../../schemas/amm-schema';
import { httpErrors } from '../../../services/error-handler';
import { logger } from '../../../services/logger';
import { sanitizeErrorMessage } from '../../../services/sanitize';
import { PumpSwap } from '../pumpswap';
import { PumpSwapConfig } from '../pumpswap.config';
import { PumpSwapAmmExecuteSwapRequest } from '../schemas';

export async function executeSwap(
  network: string,
  walletAddress: string,
  baseToken: string,
  quoteToken: string,
  amount: number,
  side: 'BUY' | 'SELL',
  poolAddress: string,
  slippagePct: number = PumpSwapConfig.config.slippagePct,
): Promise<ExecuteSwapResponseType> {
  const solana = await Solana.getInstance(network);
  const pumpSwap = await PumpSwap.getInstance(network);

  // Prepare wallet and check if it's hardware/Fireblocks
  const { wallet, isExternalSigner } = await pumpSwap.prepareWallet(walletAddress);

  // Get pool info
  const poolInfo = await pumpSwap.getPoolInfo(poolAddress);
  if (!poolInfo) {
    throw httpErrors.notFound(sanitizeErrorMessage('Pool not found: {}', poolAddress));
  }

  // Get swap quote
  const quote = await pumpSwap.quoteSwap(poolAddress, baseToken, quoteToken, amount, side, slippagePct);

  const inputToken = quote.inputToken;
  const outputToken = quote.outputToken;

  logger.info(`Executing ${amount.toFixed(4)} ${side} swap in PumpSwap pool ${poolAddress}`);

  // Get wallet public key
  const walletPublicKey = isExternalSigner ? await solana.getPublicKey(walletAddress) : (wallet as any).publicKey;

  // Build swap instructions using the SDK
  const swapState = await pumpSwap.onlineSdk.swapSolanaState(
    new (await import('@solana/web3.js')).PublicKey(poolAddress),
    walletPublicKey,
  );

  let swapInstructions: TransactionInstruction[];
  if (side === 'SELL') {
    swapInstructions = await pumpSwap.offlineSdk.sellBaseInput(swapState, quote.amountIn, slippagePct / 100);
  } else {
    swapInstructions = await pumpSwap.offlineSdk.buyBaseInput(
      swapState,
      quote.amountOut, // base amount we want to buy
      slippagePct / 100,
    );
  }

  // Build versioned transaction with compute budget
  const COMPUTE_UNITS = 300000;
  const priorityFeeInLamports = await solana.estimateGasPrice();
  const priorityFeePerCU = Math.floor(priorityFeeInLamports * 1e6);

  const computeBudgetIxs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNITS }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFeePerCU }),
  ];

  const allInstructions = [...computeBudgetIxs, ...swapInstructions];

  const { blockhash } = await solana.connection.getLatestBlockhash();

  const messageV0 = new TransactionMessage({
    payerKey: walletPublicKey,
    recentBlockhash: blockhash,
    instructions: allInstructions,
  }).compileToV0Message();

  let transaction = new VersionedTransaction(messageV0);

  // Sign transaction
  transaction = (await pumpSwap.signTransaction(
    transaction,
    walletAddress,
    isExternalSigner,
    wallet,
  )) as VersionedTransaction;

  // Simulate transaction
  await solana.simulateWithErrorHandling(transaction);

  const { confirmed, signature, txData } = await solana.sendAndConfirmRawTransaction(transaction);

  // Handle confirmation status
  const result = await solana.handleConfirmation(
    signature,
    confirmed,
    txData,
    inputToken.address,
    outputToken.address,
    walletAddress,
    side,
  );

  if (result.status === 1) {
    logger.info(
      `PumpSwap swap executed successfully: ${result.data?.amountIn.toFixed(4)} ${inputToken.symbol} -> ${result.data?.amountOut.toFixed(4)} ${outputToken.symbol}`,
    );
  }

  return result as ExecuteSwapResponseType;
}

export const executeSwapRoute: FastifyPluginAsync = async (fastify) => {
  const walletAddressExample = await Solana.getWalletAddressExample();

  fastify.post<{
    Body: ExecuteSwapRequestType;
    Reply: ExecuteSwapResponseType;
  }>(
    '/execute-swap',
    {
      schema: {
        description: 'Execute a swap on PumpSwap AMM',
        tags: ['/connector/pumpswap'],
        body: {
          ...PumpSwapAmmExecuteSwapRequest,
          properties: {
            ...PumpSwapAmmExecuteSwapRequest.properties,
            network: { type: 'string', default: 'mainnet-beta' },
            walletAddress: { type: 'string', examples: [walletAddressExample] },
            baseToken: { type: 'string', examples: ['SOL'] },
            quoteToken: { type: 'string', examples: ['USDC'] },
            amount: { type: 'number', examples: [0.01] },
            side: { type: 'string', examples: ['SELL'] },
            poolAddress: { type: 'string', examples: [''] },
            slippagePct: { type: 'number', examples: [2] },
          },
        },
        response: { 200: ExecuteSwapResponse },
      },
    },
    async (request) => {
      try {
        const { network, walletAddress, baseToken, quoteToken, amount, side, poolAddress, slippagePct } =
          request.body as typeof PumpSwapAmmExecuteSwapRequest._type;

        let poolAddressToUse = poolAddress;
        if (!poolAddressToUse) {
          const solana = await Solana.getInstance(network);
          const baseTokenInfo = await solana.getToken(baseToken);
          const quoteTokenInfo = await solana.getToken(quoteToken);

          if (!baseTokenInfo || !quoteTokenInfo) {
            throw httpErrors.badRequest(
              sanitizeErrorMessage('Token not found: {}', !baseTokenInfo ? baseToken : quoteToken),
            );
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

        return await executeSwap(
          network,
          walletAddress,
          baseToken,
          quoteToken,
          amount,
          side as 'BUY' | 'SELL',
          poolAddressToUse,
          slippagePct,
        );
      } catch (e) {
        logger.error(e);
        if (e.statusCode) throw e;
        throw httpErrors.internalServerError('Swap execution failed');
      }
    },
  );
};

export default executeSwapRoute;
