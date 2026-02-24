import { Static } from '@sinclair/typebox';
import { VersionedTransaction, TransactionMessage, ComputeBudgetProgram, PublicKey } from '@solana/web3.js';
import BN from 'bn.js';
import { Decimal } from 'decimal.js';
import { FastifyPluginAsync, FastifyInstance } from 'fastify';

import { Solana } from '../../../chains/solana/solana';
import {
  AddLiquidityResponse,
  AddLiquidityResponseType,
  QuoteLiquidityResponseType,
} from '../../../schemas/amm-schema';
import { logger } from '../../../services/logger';
import { PumpSwap } from '../pumpswap';
import { PumpSwapConfig } from '../pumpswap.config';
import { PumpSwapAmmAddLiquidityRequest } from '../schemas';

import { quoteLiquidity } from './quoteLiquidity';

async function addLiquidity(
  _fastify: FastifyInstance,
  network: string,
  walletAddress: string,
  poolAddress: string,
  baseTokenAmount: number,
  quoteTokenAmount: number,
  slippagePct: number = PumpSwapConfig.config.slippagePct,
): Promise<AddLiquidityResponseType> {
  const solana = await Solana.getInstance(network);
  const pumpSwap = await PumpSwap.getInstance(network);

  // Prepare wallet
  const { wallet, isExternalSigner } = await pumpSwap.prepareWallet(walletAddress);
  const walletPublicKey = isExternalSigner ? await solana.getPublicKey(walletAddress) : (wallet as any).publicKey;

  const pool = await pumpSwap.fetchPool(poolAddress);
  if (!pool) {
    throw _fastify.httpErrors.notFound(`Pool not found for address: ${poolAddress}`);
  }

  // Quote liquidity to get adjusted amounts
  const quoteResponse = (await quoteLiquidity(
    _fastify,
    network,
    poolAddress,
    baseTokenAmount,
    quoteTokenAmount,
    slippagePct,
  )) as QuoteLiquidityResponseType;

  const { baseLimited } = quoteResponse;

  logger.info(`Adding liquidity to PumpSwap pool ${poolAddress}...`);
  logger.info(
    `Quote response: baseLimited=${baseLimited}, base=${quoteResponse.baseTokenAmount}, quote=${quoteResponse.quoteTokenAmount}`,
  );

  // Get liquidity state from SDK
  const poolKey = new PublicKey(poolAddress);
  const liquidityState = await pumpSwap.onlineSdk.liquiditySolanaState(poolKey, walletPublicKey);

  // Determine the amount to deposit based on which side is limited
  const slippage = slippagePct / 100;

  const { getMintAuto } = await import('../pumpswap');
  const baseMintInfo = await getMintAuto(solana.connection, pool.baseMint);
  const quoteMintInfo = await getMintAuto(solana.connection, pool.quoteMint);

  let depositInstructions;
  if (baseLimited) {
    // Deposit using base amount
    const baseRaw = new BN(new Decimal(baseTokenAmount).mul(10 ** baseMintInfo.decimals).toFixed(0));
    const result = pumpSwap.offlineSdk.depositBaseInput(liquidityState, baseRaw, slippage);
    depositInstructions = await pumpSwap.offlineSdk.depositInstructionsInternal(
      liquidityState,
      result.lpToken,
      result.maxBase,
      result.maxQuote,
    );
  } else {
    // Deposit using quote amount
    const quoteRaw = new BN(new Decimal(quoteTokenAmount).mul(10 ** quoteMintInfo.decimals).toFixed(0));
    const result = pumpSwap.offlineSdk.depositQuoteInput(liquidityState, quoteRaw, slippage);
    depositInstructions = await pumpSwap.offlineSdk.depositInstructionsInternal(
      liquidityState,
      result.lpToken,
      result.maxBase,
      result.maxQuote,
    );
  }

  // Build versioned transaction with compute budget
  const COMPUTE_UNITS = 400000;
  const priorityFeeInLamports = await solana.estimateGasPrice();
  const priorityFeePerCU = Math.floor(priorityFeeInLamports * 1e6);

  const computeBudgetIxs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNITS }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFeePerCU }),
  ];

  const allInstructions = [...computeBudgetIxs, ...depositInstructions];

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

  await solana.simulateWithErrorHandling(transaction, _fastify);

  const { confirmed, signature, txData } = await solana.sendAndConfirmRawTransaction(transaction);
  if (confirmed && txData) {
    const { balanceChanges } = await solana.extractBalanceChangesAndFee(signature, walletAddress, [
      pool.baseMint.toBase58(),
      pool.quoteMint.toBase58(),
    ]);

    return {
      signature,
      status: 1,
      data: {
        fee: txData.meta.fee / 1e9,
        baseTokenAmountAdded: balanceChanges[0],
        quoteTokenAmountAdded: balanceChanges[1],
      },
    };
  } else {
    return {
      signature,
      status: 0,
    };
  }
}

export const addLiquidityRoute: FastifyPluginAsync = async (fastify) => {
  fastify.post<{
    Body: Static<typeof PumpSwapAmmAddLiquidityRequest>;
    Reply: AddLiquidityResponseType;
  }>(
    '/add-liquidity',
    {
      schema: {
        description: 'Add liquidity to a PumpSwap AMM pool',
        tags: ['/connector/pumpswap'],
        body: PumpSwapAmmAddLiquidityRequest,
        response: {
          200: AddLiquidityResponse,
        },
      },
    },
    async (request) => {
      try {
        const { network, walletAddress, poolAddress, baseTokenAmount, quoteTokenAmount, slippagePct } = request.body;

        return await addLiquidity(
          fastify,
          network,
          walletAddress,
          poolAddress,
          baseTokenAmount,
          quoteTokenAmount,
          slippagePct,
        );
      } catch (e) {
        logger.error(e);
        if (e.statusCode) throw e;
        throw fastify.httpErrors.internalServerError('Internal server error');
      }
    },
  );
};

export default addLiquidityRoute;
