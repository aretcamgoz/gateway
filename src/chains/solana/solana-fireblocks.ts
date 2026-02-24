import { Fireblocks, TransactionOperation, TransactionStateEnum } from '@fireblocks/ts-sdk';
import { PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';

import {
  FireblocksConfig,
  loadFireblocksConfig,
  loadFireblocksPemKey,
  validateVaultAccountId,
} from '../../services/fireblocks-service';
import { logger } from '../../services/logger';
import { getFireblocksWalletByAddress } from '../../wallet/utils';

// Mapping of Solana network names to Fireblocks asset IDs
const SOLANA_ASSET_IDS: Record<string, string> = {
  'mainnet-beta': 'SOL',
  devnet: 'SOL_TEST',
};

export function getSolanaAssetId(network: string): string {
  return SOLANA_ASSET_IDS[network] || 'SOL';
}

/**
 * Fireblocks signer for Solana transactions.
 * Follows the same pattern as SolanaLedger — takes an unsigned transaction,
 * signs it via Fireblocks API, and returns the signed transaction.
 *
 * Uses @fireblocks/ts-sdk with RAW signing operation.
 */
export class SolanaFireblocks {
  private fireblocksClient: Fireblocks | null = null;
  private config: FireblocksConfig;

  constructor() {
    this.config = loadFireblocksConfig();
  }

  /**
   * Initialize the Fireblocks SDK client lazily.
   */
  private async ensureClient(): Promise<Fireblocks> {
    if (this.fireblocksClient) {
      return this.fireblocksClient;
    }

    const secretKey = await loadFireblocksPemKey(this.config);
    // The @fireblocks/ts-sdk expects basePath with /v1 suffix (e.g. 'https://api.fireblocks.io/v1'),
    // but the config template stores the base URL without it. Normalize here.
    const basePath = this.config.apiBaseUrl.endsWith('/v1')
      ? this.config.apiBaseUrl
      : `${this.config.apiBaseUrl.replace(/\/+$/, '')}/v1`;
    this.fireblocksClient = new Fireblocks({
      apiKey: this.config.apiKey,
      basePath,
      secretKey,
    });
    return this.fireblocksClient;
  }

  /**
   * Sign a Solana transaction using Fireblocks RAW signing API.
   * @param address The wallet address (public key base58)
   * @param transaction The unsigned transaction to sign
   * @param network The Solana network (mainnet-beta or devnet)
   * @returns The signed transaction
   */
  public async signTransaction(
    address: string,
    transaction: Transaction | VersionedTransaction,
    network: string = 'mainnet-beta',
  ): Promise<Transaction | VersionedTransaction> {
    logger.info(`Signing Solana transaction with Fireblocks for address: ${address}`);

    const fbWallet = await getFireblocksWalletByAddress('solana', address);
    if (!fbWallet) {
      throw new Error(`Fireblocks wallet not found for Solana address: ${address}`);
    }

    const assetId = fbWallet.assetId || getSolanaAssetId(network);

    try {
      const client = await this.ensureClient();

      // Serialize the transaction message (not full tx) for signing
      const rawBytes =
        transaction instanceof VersionedTransaction ? transaction.message.serialize() : transaction.serializeMessage();
      const messageBytes = Buffer.from(rawBytes as Uint8Array);

      const content = messageBytes.toString('hex');

      // Use RAW signing — Fireblocks signs the raw message bytes
      const createTxResponse = await client.transactions.createTransaction({
        transactionRequest: {
          operation: TransactionOperation.Raw,
          assetId,
          source: {
            type: 'VAULT_ACCOUNT' as any,
            id: fbWallet.vaultAccountId.toString(),
          },
          extraParameters: {
            rawMessageData: {
              messages: [
                {
                  content,
                },
              ],
            },
          },
          note: `Gateway Solana transaction (${network})`,
        },
      });

      const txId = createTxResponse.data?.id;
      if (!txId) {
        throw new Error('Fireblocks did not return a transaction ID');
      }

      logger.info(`Fireblocks Solana raw signing request created: ${txId}`);

      // Poll for completion
      const signedResult = await this.pollForCompletion(client, txId);

      // Extract signature from the response
      const signedMessages = signedResult.signedMessages;
      if (!signedMessages || signedMessages.length === 0 || !signedMessages[0].signature) {
        throw new Error('No signature returned from Fireblocks');
      }

      const fullSig = signedMessages[0].signature.fullSig;
      if (!fullSig) {
        throw new Error('No fullSig in Fireblocks signature response');
      }

      // Convert hex signature to bytes
      const signatureBytes = new Uint8Array(Buffer.from(fullSig, 'hex'));

      // Add signature to the transaction
      const publicKey = new PublicKey(address);
      if (transaction instanceof VersionedTransaction) {
        transaction.addSignature(publicKey, signatureBytes);
      } else {
        // For legacy transactions, find or add the signer entry
        const signerIndex = transaction.signatures.findIndex((sig) => sig.publicKey.equals(publicKey));
        if (signerIndex >= 0) {
          transaction.signatures[signerIndex].signature = Buffer.from(signatureBytes);
        } else {
          transaction.signatures.push({
            publicKey,
            signature: Buffer.from(signatureBytes),
          });
        }
      }

      logger.info('Solana transaction signed successfully with Fireblocks');
      return transaction;
    } catch (error: any) {
      logger.error(`Failed to sign Solana transaction with Fireblocks: ${error.message}`);

      if (error.message.includes('rejected') || error.message.includes('REJECTED')) {
        throw new Error('Transaction rejected by Fireblocks policy');
      } else if (error.message.includes('timeout') || error.message.includes('TIMEOUT')) {
        throw new Error('Fireblocks transaction signing timed out. Please try again.');
      }

      throw error;
    }
  }

  /**
   * Poll Fireblocks for transaction completion.
   */
  private async pollForCompletion(client: Fireblocks, txId: string, timeoutMs: number = 120000): Promise<any> {
    const startTime = Date.now();
    const terminalFailureStates: string[] = [
      TransactionStateEnum.Failed,
      TransactionStateEnum.Rejected,
      TransactionStateEnum.Cancelled,
      TransactionStateEnum.Blocked,
      TransactionStateEnum.Timeout,
    ];

    while (Date.now() - startTime < timeoutMs) {
      const txInfo = await client.transactions.getTransaction({ txId });
      const status = txInfo.data?.status;

      if (status === TransactionStateEnum.Completed) {
        return txInfo.data;
      }

      if (status && terminalFailureStates.includes(status)) {
        throw new Error(`Fireblocks transaction ${txId} ${status}: ${txInfo.data?.subStatus || 'unknown reason'}`);
      }

      await new Promise((resolve) => setTimeout(resolve, this.config.pollingInterval));
    }

    throw new Error(`Fireblocks Solana signing timed out after ${timeoutMs}ms for txId: ${txId}`);
  }

  /**
   * Get the Solana address for a Fireblocks vault account.
   */
  public async getAddress(vaultAccountId: number, network: string = 'mainnet-beta'): Promise<string> {
    validateVaultAccountId(vaultAccountId);
    const client = await this.ensureClient();
    const assetId = getSolanaAssetId(network);

    const response = await client.vaults.getVaultAccountAssetAddressesPaginated({
      vaultAccountId: vaultAccountId.toString(),
      assetId,
    });

    const addresses = response.data?.addresses;
    if (!addresses || addresses.length === 0) {
      throw new Error(`No Solana address found for vault account ${vaultAccountId} with asset ${assetId}`);
    }

    const addr = addresses[0].address;
    if (!addr) {
      throw new Error(`Empty address returned for vault account ${vaultAccountId}`);
    }

    return addr;
  }
}
