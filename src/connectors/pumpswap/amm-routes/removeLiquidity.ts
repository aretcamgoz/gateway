import { lpMintPda } from '@pump-fun/pump-swap-sdk';
import { Static } from '@sinclair/typebox';
import { VersionedTransaction, TransactionMessage, ComputeBudgetProgram, PublicKey } from '@solana/web3.js';
import BN from 'bn.js';
import { Decimal } from 'decimal.js';
import { FastifyPluginAsync, FastifyInstance } from 'fastify';

import { Solana } from '../../../chains/solana/solana';
import { RemoveLiquidityResponse, RemoveLiquidityResponseType } from '../../../schemas/amm-schema';
import { logger } from '../../../services/logger';
import { PumpSwap } from '../pumpswap';
import { PumpSwapConfig } from '../pumpswap.config';
import { PumpSwapAmmRemoveLiquidityRequest } from '../schemas';

async function removeLiquidity(
  _fastify: FastifyInstance,
  network: string,
  walletAddress: string,
  poolAddress: string,
  percentageToRemove: number,
): Promise<RemoveLiquidityResponseType> {
  const solana = await Solana.getInstance(network);
  const pumpSwap = await PumpSwap.getInstance(network);

  // Prepare wallet
  const { wallet, isExternalSigner } = await pumpSwap.prepareWallet(walletAddress);
  const walletPublicKey = isExternalSigner ? await solana.getPublicKey(walletAddress) : (wallet as any).publicKey;

  const pool = await pumpSwap.fetchPool(poolAddress);

  if (percentageToRemove <= 0 || percentageToRemove > 100) {
    throw new Error('Invalid percentageToRemove - must be between 0 and 100');
  }

  // Get LP mint and user's LP token balance
  const poolKey = new PublicKey(poolAddress);
  const lpMint = lpMintPda(poolKey);

  const lpTokenAccounts = await solana.connection.getTokenAccountsByOwner(walletPublicKey, {
    mint: lpMint,
  });

  if (lpTokenAccounts.value.length === 0) {
    throw new Error(`No LP token account found for pool ${poolAddress}`);
  }

  const lpTokenAccount = lpTokenAccounts.value[0].pubkey;
  const accountInfo = await solana.connection.getTokenAccountBalance(lpTokenAccount);
  const lpBalance = new BN(accountInfo.value.amount);

  if (lpBalance.isZero()) {
    throw new Error('LP token balance is zero - nothing to remove');
  }

  // Calculate LP amount to remove
  const lpAmountToRemove = new BN(new Decimal(lpBalance.toString()).mul(percentageToRemove / 100).toFixed(0));

  logger.info(`Removing ${percentageToRemove.toFixed(4)}% liquidity from PumpSwap pool ${poolAddress}...`);

  // Get liquidity state
  const liquidityState = await pumpSwap.onlineSdk.liquiditySolanaState(poolKey, walletPublicKey);

  // Calculate withdraw amounts with slippage
  const slippage = PumpSwapConfig.config.slippagePct / 100;
  const withdrawResult = pumpSwap.offlineSdk.withdrawInputs(liquidityState, lpAmountToRemove, slippage);

  // Build withdraw instructions
  const withdrawInstructions = await pumpSwap.offlineSdk.withdrawInstructionsInternal(
    liquidityState,
    lpAmountToRemove,
    withdrawResult.minBase,
    withdrawResult.minQuote,
  );

  // Build versioned transaction with compute budget
  const COMPUTE_UNITS = 600000;
  const priorityFeeInLamports = await solana.estimateGasPrice();
  const priorityFeePerCU = Math.floor(priorityFeeInLamports * 1e6);

  const computeBudgetIxs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNITS }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFeePerCU }),
  ];

  const allInstructions = [...computeBudgetIxs, ...withdrawInstructions];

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

    logger.info(
      `Liquidity removed from PumpSwap pool ${poolAddress}: ${Math.abs(balanceChanges[0]).toFixed(4)} base, ${Math.abs(balanceChanges[1]).toFixed(4)} quote`,
    );

    return {
      signature,
      status: 1,
      data: {
        fee: txData.meta.fee / 1e9,
        baseTokenAmountRemoved: Math.abs(balanceChanges[0]),
        quoteTokenAmountRemoved: Math.abs(balanceChanges[1]),
      },
    };
  } else {
    return {
      signature,
      status: 0,
    };
  }
}

export const removeLiquidityRoute: FastifyPluginAsync = async (fastify) => {
  fastify.post<{
    Body: Static<typeof PumpSwapAmmRemoveLiquidityRequest>;
    Reply: RemoveLiquidityResponseType;
  }>(
    '/remove-liquidity',
    {
      schema: {
        description: 'Remove liquidity from a PumpSwap AMM pool',
        tags: ['/connector/pumpswap'],
        body: PumpSwapAmmRemoveLiquidityRequest,
        response: {
          200: RemoveLiquidityResponse,
        },
      },
    },
    async (request) => {
      try {
        const { network, walletAddress, poolAddress, percentageToRemove } = request.body;

        return await removeLiquidity(fastify, network, walletAddress, poolAddress, percentageToRemove);
      } catch (e) {
        logger.error(e);
        if (e.statusCode) throw e;
        throw fastify.httpErrors.internalServerError('Internal server error');
      }
    },
  );
};

export default removeLiquidityRoute;
