import sensible from '@fastify/sensible';
import { FastifyPluginAsync, FastifyInstance } from 'fastify';

import { Ethereum } from '../../chains/ethereum/ethereum';
import { Solana } from '../../chains/solana/solana';
import { SolanaFireblocks, getSolanaAssetId } from '../../chains/solana/solana-fireblocks';
import { updateDefaultWallet } from '../../config/utils';
import { FireblocksService, isFireblocksConfigured } from '../../services/fireblocks-service';
import { logger } from '../../services/logger';
import {
  AddFireblocksWalletRequest,
  AddFireblocksWalletResponse,
  AddFireblocksWalletRequestSchema,
  AddFireblocksWalletResponseSchema,
} from '../schemas';
import { validateChainName, getFireblocksWallets, saveFireblocksWallets, FireblocksWalletData } from '../utils';

/**
 * Resolve address and build wallet data for an Ethereum Fireblocks wallet.
 */
async function resolveEthereumFireblocks(
  vaultAccountId: number,
  network: string,
): Promise<{ address: string; walletData: Omit<FireblocksWalletData, 'addedAt'> }> {
  const fireblocksService = FireblocksService.getInstance();
  const ethereum = await Ethereum.getInstance(network);
  await ethereum.init();

  const address = await fireblocksService.getAddress(vaultAccountId, ethereum.chainId, ethereum.rpcUrl);
  const validatedAddress = Ethereum.validateAddress(address);

  return {
    address: validatedAddress,
    walletData: {
      address: validatedAddress,
      vaultAccountId,
      chainId: ethereum.chainId,
    },
  };
}

/**
 * Resolve address and build wallet data for a Solana Fireblocks wallet.
 */
async function resolveSolanaFireblocks(
  vaultAccountId: number,
  network: string,
): Promise<{ address: string; walletData: Omit<FireblocksWalletData, 'addedAt'> }> {
  const solanaFireblocks = new SolanaFireblocks();
  const address = await solanaFireblocks.getAddress(vaultAccountId, network);
  const validatedAddress = Solana.validateAddress(address);
  const assetId = getSolanaAssetId(network);

  return {
    address: validatedAddress,
    walletData: {
      address: validatedAddress,
      vaultAccountId,
      chainId: 0, // Solana doesn't use numeric chainId in the same way
      assetId,
    },
  };
}

async function addFireblocksWallet(
  fastify: FastifyInstance,
  req: AddFireblocksWalletRequest,
): Promise<AddFireblocksWalletResponse> {
  logger.info(`Adding Fireblocks wallet for chain: ${req.chain}, vaultAccountId: ${req.vaultAccountId}`);

  // Validate chain name
  if (!validateChainName(req.chain)) {
    throw fastify.httpErrors.badRequest(`Unrecognized chain name: ${req.chain}`);
  }

  const chain = req.chain.toLowerCase();
  if (chain !== 'ethereum' && chain !== 'solana') {
    throw fastify.httpErrors.badRequest('Fireblocks wallet integration supports Ethereum and Solana chains');
  }

  // Check Fireblocks is configured
  if (!isFireblocksConfigured()) {
    throw fastify.httpErrors.badRequest(
      'Fireblocks is not configured. Please set apiKey and privateKeyPath in conf/fireblocks.yml',
    );
  }

  // Validate vault account ID
  try {
    FireblocksService.validateVaultAccountId(req.vaultAccountId);
  } catch {
    throw fastify.httpErrors.badRequest('Invalid vault account ID: must be a non-negative integer');
  }

  // Determine default network per chain
  const network = req.network || (chain === 'solana' ? 'mainnet-beta' : 'mainnet');

  try {
    // Resolve address based on chain type
    const { address: validatedAddress, walletData: partialData } =
      chain === 'solana'
        ? await resolveSolanaFireblocks(req.vaultAccountId, network)
        : await resolveEthereumFireblocks(req.vaultAccountId, network);

    logger.info(`Fireblocks vault ${req.vaultAccountId} resolved to ${chain} address: ${validatedAddress}`);

    // Check for duplicates
    const existingWallets = await getFireblocksWallets(req.chain);
    const existingIndex = existingWallets.findIndex((w) => w.address.toLowerCase() === validatedAddress.toLowerCase());

    const walletData: FireblocksWalletData = {
      ...partialData,
      addedAt: new Date().toISOString(),
    };

    if (existingIndex >= 0) {
      // Update existing entry
      const updatedWallets = [...existingWallets];
      updatedWallets[existingIndex] = walletData;
      await saveFireblocksWallets(req.chain, updatedWallets);

      if (req.setDefault) {
        updateDefaultWallet(fastify, req.chain, validatedAddress);
      }

      return {
        address: validatedAddress,
        vaultAccountId: req.vaultAccountId,
        message: `Fireblocks wallet ${validatedAddress} updated successfully`,
      };
    }

    // Add new wallet
    const updatedWallets = [...existingWallets, walletData];
    await saveFireblocksWallets(req.chain, updatedWallets);

    if (req.setDefault) {
      updateDefaultWallet(fastify, req.chain, validatedAddress);
    }

    return {
      address: validatedAddress,
      vaultAccountId: req.vaultAccountId,
      message: `Fireblocks wallet ${validatedAddress} added successfully`,
    };
  } catch (error: any) {
    logger.error(`Failed to add Fireblocks wallet: ${error.message}`);

    if (error.statusCode) {
      throw error;
    }

    if (error.message.includes('not found') || error.message.includes('not configured')) {
      throw fastify.httpErrors.badRequest(
        'Fireblocks wallet not found or not configured for the specified vault account',
      );
    }

    throw fastify.httpErrors.internalServerError('Failed to add Fireblocks wallet. Check server logs for details.');
  }
}

export const addFireblocksWalletRoute: FastifyPluginAsync = async (fastify) => {
  await fastify.register(sensible);

  fastify.post<{
    Body: AddFireblocksWalletRequest;
    Reply: AddFireblocksWalletResponse;
  }>(
    '/add-fireblocks',
    {
      schema: {
        description: 'Add a Fireblocks vault wallet (Ethereum/EVM or Solana)',
        tags: ['/wallet'],
        body: AddFireblocksWalletRequestSchema,
        response: {
          200: AddFireblocksWalletResponseSchema,
        },
      },
    },
    async (request) => {
      return await addFireblocksWallet(fastify, request.body);
    },
  );
};

export default addFireblocksWalletRoute;
