import sensible from '@fastify/sensible';
import { FastifyPluginAsync, FastifyInstance } from 'fastify';

import { Ethereum } from '../../chains/ethereum/ethereum';
import { updateDefaultWallet } from '../../config/utils';
import { FireblocksService } from '../../services/fireblocks-service';
import { logger } from '../../services/logger';
import {
  AddFireblocksWalletRequest,
  AddFireblocksWalletResponse,
  AddFireblocksWalletRequestSchema,
  AddFireblocksWalletResponseSchema,
} from '../schemas';
import { validateChainName, getFireblocksWallets, saveFireblocksWallets, FireblocksWalletData } from '../utils';

async function addFireblocksWallet(
  fastify: FastifyInstance,
  req: AddFireblocksWalletRequest,
): Promise<AddFireblocksWalletResponse> {
  logger.info(`Adding Fireblocks wallet for chain: ${req.chain}, vaultAccountId: ${req.vaultAccountId}`);

  // Validate chain name
  if (!validateChainName(req.chain)) {
    throw fastify.httpErrors.badRequest(`Unrecognized chain name: ${req.chain}`);
  }

  // Only EVM chains supported for now
  if (req.chain.toLowerCase() !== 'ethereum') {
    throw fastify.httpErrors.badRequest('Fireblocks wallet integration currently supports only Ethereum/EVM chains');
  }

  // Check Fireblocks is configured
  const fireblocksService = FireblocksService.getInstance();
  if (!fireblocksService.isConfigured()) {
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

  const network = req.network || 'mainnet';

  try {
    // Get the Ethereum instance to resolve chainId and rpcUrl
    const ethereum = await Ethereum.getInstance(network);
    await ethereum.init();

    // Get address from Fireblocks for this vault account
    const address = await fireblocksService.getAddress(req.vaultAccountId, ethereum.chainId, ethereum.rpcUrl);

    // Validate address format
    const validatedAddress = Ethereum.validateAddress(address);
    logger.info(`Fireblocks vault ${req.vaultAccountId} resolved to address: ${validatedAddress}`);

    // Check for duplicates
    const existingWallets = await getFireblocksWallets(req.chain);
    const existingIndex = existingWallets.findIndex((w) => w.address.toLowerCase() === validatedAddress.toLowerCase());

    const walletData: FireblocksWalletData = {
      address: validatedAddress,
      vaultAccountId: req.vaultAccountId,
      chainId: ethereum.chainId,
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
        description: 'Add a Fireblocks vault wallet (EVM chains)',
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
