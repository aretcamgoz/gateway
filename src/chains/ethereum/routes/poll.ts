import { BigNumber, ethers, utils } from 'ethers';
import { FastifyPluginAsync, FastifyInstance } from 'fastify';

import { PollRequestType, PollResponseType, PollResponseSchema } from '../../../schemas/chain-schema';
import { getConnector } from '../../../services/connection-manager';
import { logger } from '../../../services/logger';
import { Ethereum } from '../ethereum';
import { EthereumPollRequest } from '../schemas';

// ERC-20 Transfer event topic0
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

// Minimal ERC-20 ABI for decimals() call
const ERC20_DECIMALS_ABI = ['function decimals() view returns (uint8)'];

// Helper function for transaction response formatting
const toEthereumTransactionResponse = (response: ethers.providers.TransactionResponse | null) => {
  if (response) {
    let gasPrice = null;
    if (response.gasPrice) {
      gasPrice = response.gasPrice.toString();
    }
    return {
      ...response,
      gasPrice,
      gasLimit: response.gasLimit.toString(),
      value: response.value.toString(),
    };
  }

  return null;
};

/**
 * Extract address from a 32-byte padded topic (remove leading 0x000...0 padding).
 */
function addressFromTopic(topic: string): string {
  return utils.getAddress('0x' + topic.slice(26));
}

/**
 * Fetch ERC-20 decimals for a token address. Returns 18 as fallback.
 */
async function getTokenDecimals(provider: ethers.providers.Provider, tokenAddress: string): Promise<number> {
  try {
    const contract = new ethers.Contract(tokenAddress, ERC20_DECIMALS_ABI, provider);
    return await contract.decimals();
  } catch {
    logger.warn(`Failed to fetch decimals for ${tokenAddress}, defaulting to 18`);
    return 18;
  }
}

/**
 * Parse ERC-20 Transfer events from receipt logs and compute amountIn/amountOut
 * relative to the wallet address.
 */
async function parseTransferAmounts(
  provider: ethers.providers.Provider,
  logs: ethers.providers.Log[],
  walletAddress: string,
): Promise<{
  tokenIn: string | undefined;
  tokenOut: string | undefined;
  amountIn: string | undefined;
  amountOut: string | undefined;
}> {
  const wallet = walletAddress.toLowerCase();

  // Accumulate raw amounts per token per direction
  const outByToken = new Map<string, BigNumber>(); // wallet → other
  const inByToken = new Map<string, BigNumber>(); // other → wallet

  for (const log of logs) {
    if (log.topics.length < 3 || log.topics[0] !== TRANSFER_TOPIC) continue;

    const from = addressFromTopic(log.topics[1]).toLowerCase();
    const to = addressFromTopic(log.topics[2]).toLowerCase();
    const amount = BigNumber.from(log.data);
    const token = log.address.toLowerCase();

    if (from === wallet) {
      outByToken.set(token, (outByToken.get(token) || BigNumber.from(0)).add(amount));
    }
    if (to === wallet) {
      inByToken.set(token, (inByToken.get(token) || BigNumber.from(0)).add(amount));
    }
  }

  // Pick the primary token for each direction (largest raw amount if multiple)
  let tokenIn: string | undefined;
  let rawIn = BigNumber.from(0);
  for (const [token, amount] of outByToken) {
    if (amount.gt(rawIn)) {
      rawIn = amount;
      tokenIn = token;
    }
  }

  let tokenOut: string | undefined;
  let rawOut = BigNumber.from(0);
  for (const [token, amount] of inByToken) {
    if (amount.gt(rawOut)) {
      rawOut = amount;
      tokenOut = token;
    }
  }

  // Convert to human-readable with decimals
  let amountIn: string | undefined;
  let amountOut: string | undefined;

  if (tokenIn && rawIn.gt(0)) {
    const decimals = await getTokenDecimals(provider, tokenIn);
    amountIn = utils.formatUnits(rawIn, decimals);
  }

  if (tokenOut && rawOut.gt(0)) {
    const decimals = await getTokenDecimals(provider, tokenOut);
    amountOut = utils.formatUnits(rawOut, decimals);
  }

  return {
    tokenIn: tokenIn ? utils.getAddress(tokenIn) : undefined,
    tokenOut: tokenOut ? utils.getAddress(tokenOut) : undefined,
    amountIn,
    amountOut,
  };
}

export async function pollEthereumTransaction(
  fastify: FastifyInstance,
  network: string,
  signature: string,
  connector?: string,
): Promise<PollResponseType> {
  try {
    const ethereum = await Ethereum.getInstance(network);

    const currentBlock = await ethereum.getCurrentBlockNumber();
    let txData = await ethereum.getTransaction(signature);
    let txBlock, txReceipt, txStatus;
    if (!txData) {
      const MAX_RETRIES = 3;
      const RETRY_DELAY_MS = 1000;
      let retryCount = 0;

      while (retryCount < MAX_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        txData = await ethereum.getTransaction(signature);
        if (txData) break;
        retryCount++;
      }

      if (!txData) {
        // tx not found after retries
        logger.info(`Transaction ${signature} not found in mempool or does not exist after ${MAX_RETRIES} retries.`);
        txBlock = -1;
        txReceipt = null;
        txStatus = -1;
      }
    }

    // Fields populated when txStatus = 1 (confirmed)
    let fee: number | null = null;
    let gasUsed: number | undefined;
    let effectiveGasPrice: string | undefined;
    let tokenIn: string | undefined;
    let tokenOut: string | undefined;
    let amountIn: string | undefined;
    let amountOut: string | undefined;

    if (txData) {
      txReceipt = await ethereum.getTransactionReceipt(signature);
      if (txReceipt === null) {
        // tx is in the mempool
        txBlock = -1;
        txReceipt = null;

        // In stateless approach, we simply check if the transaction is still pending
        // We use a basic status code of 0 for pending transactions in mempool
        txStatus = 0;

        // Check if transaction is likely to be processed based on gas price
        if (txData.gasPrice) {
          const currentGasPrice = await ethereum.estimateGasPrice();
          // Convert current gas price from GWEI to wei for comparison
          const currentGasPriceWei = currentGasPrice * 1e9;
          // If the transaction's gas price is significantly lower than current gas price,
          // it might be stuck (status 3), otherwise it's likely to be processed (status 2)
          if (txData.gasPrice.toNumber() < currentGasPriceWei * 0.8) {
            txStatus = 3; // Likely stuck
          } else {
            txStatus = 2; // Likely to be processed
          }
        }
      } else {
        // tx has been processed
        txBlock = txReceipt.blockNumber;
        txStatus = typeof txReceipt.status === 'number' ? 1 : -1;

        // Extract gas and fee data from receipt
        if (txReceipt.gasUsed) {
          gasUsed = txReceipt.gasUsed.toNumber();
        }
        if (txReceipt.effectiveGasPrice) {
          effectiveGasPrice = txReceipt.effectiveGasPrice.toString();
        }
        if (txReceipt.gasUsed && txReceipt.effectiveGasPrice) {
          const feeWei = txReceipt.gasUsed.mul(txReceipt.effectiveGasPrice);
          fee = parseFloat(utils.formatEther(feeWei));
        }

        // Parse ERC-20 Transfer events for amountIn/amountOut
        if (txStatus === 1 && txData.from && txReceipt.logs.length > 0) {
          try {
            const transfers = await parseTransferAmounts(ethereum.provider, txReceipt.logs, txData.from);
            tokenIn = transfers.tokenIn;
            tokenOut = transfers.tokenOut;
            amountIn = transfers.amountIn;
            amountOut = transfers.amountOut;
          } catch (err) {
            logger.warn(`Failed to parse transfer amounts for ${signature}: ${err.message}`);
          }
        }

        // decode logs
        if (connector) {
          try {
            const connectorInstance: any = await getConnector('ethereum', network, connector);

            txReceipt.logs = connectorInstance.abiDecoder?.decodeLogs(txReceipt.logs);
          } catch (e) {
            logger.error('Error with connector:', e);
            throw fastify.httpErrors.internalServerError('Failed to decode logs');
          }
        }
      }
    }

    logger.info(`Poll ethereum, signature ${signature}, status ${txStatus}.`);

    return {
      currentBlock,
      signature,
      txBlock,
      txStatus,
      txData: toEthereumTransactionResponse(txData),
      fee,
      gasUsed,
      effectiveGasPrice,
      tokenIn,
      tokenOut,
      amountIn,
      amountOut,
    };
  } catch (error) {
    if (error.statusCode) {
      throw error; // Re-throw if it's already a Fastify error
    }
    logger.error(`Error polling transaction: ${error.message}`);
    throw fastify.httpErrors.internalServerError(`Failed to poll transaction: ${error.message}`);
  }
}

export const pollRoute: FastifyPluginAsync = async (fastify) => {
  fastify.post<{
    Body: PollRequestType;
    Reply: PollResponseType;
  }>(
    '/poll',
    {
      schema: {
        description: 'Poll Ethereum transaction status',
        tags: ['/chain/ethereum'],
        body: EthereumPollRequest,
        response: {
          200: PollResponseSchema,
        },
      },
    },
    async (request) => {
      const { network, signature } = request.body;
      return await pollEthereumTransaction(fastify, network, signature);
    },
  );
};

export default pollRoute;
