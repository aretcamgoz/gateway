import {
  PumpAmmSdk,
  OnlinePumpAmmSdk,
  Pool,
  buyBaseInput,
  sellBaseInput,
  GlobalConfig,
  FeeConfig,
} from '@pump-fun/pump-swap-sdk';
import { RawMint, MintLayout, getMint, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import type { Mint } from '@solana/spl-token';
import { Keypair, PublicKey, VersionedTransaction, Transaction } from '@solana/web3.js';
import type { Connection } from '@solana/web3.js';
import BN from 'bn.js';

import { Solana } from '../../chains/solana/solana';
import { PoolInfo } from '../../schemas/amm-schema';
import { httpErrors } from '../../services/error-handler';
import { logger } from '../../services/logger';

import { PumpSwapConfig } from './pumpswap.config';

/**
 * Fetch mint info with automatic token program detection.
 * PumpSwap tokens may use Token-2022, so we try the standard program first
 * and fall back to Token-2022 on TokenInvalidAccountOwnerError.
 */
export async function getMintAuto(connection: Connection, mintAddress: PublicKey): Promise<Mint> {
  try {
    return await getMint(connection, mintAddress, undefined, TOKEN_PROGRAM_ID);
  } catch (err: any) {
    if (err.name === 'TokenInvalidAccountOwnerError' || err.message?.includes('TokenInvalidAccountOwner')) {
      return await getMint(connection, mintAddress, undefined, TOKEN_2022_PROGRAM_ID);
    }
    throw err;
  }
}

export class PumpSwap {
  private static _instances: { [name: string]: PumpSwap };
  public solana: Solana;
  public offlineSdk: PumpAmmSdk;
  public onlineSdk: OnlinePumpAmmSdk;
  public config: PumpSwapConfig.RootConfig;

  private _globalConfig: GlobalConfig | null = null;
  private _feeConfig: FeeConfig | null = null;

  private constructor() {
    this.config = PumpSwapConfig.config;
    this.solana = null;
  }

  public static async getInstance(network: string): Promise<PumpSwap> {
    if (!PumpSwap._instances) {
      PumpSwap._instances = {};
    }

    if (!PumpSwap._instances[network]) {
      const instance = new PumpSwap();
      await instance.init(network);
      PumpSwap._instances[network] = instance;
    }

    return PumpSwap._instances[network];
  }

  private async init(network: string) {
    try {
      this.solana = await Solana.getInstance(network);
      this.offlineSdk = new PumpAmmSdk();
      this.onlineSdk = new OnlinePumpAmmSdk(this.solana.connection);
      logger.info('PumpSwap initialized for network: ' + network);
    } catch (error) {
      logger.error('PumpSwap initialization failed:', error);
      throw error;
    }
  }

  async getGlobalConfig(): Promise<GlobalConfig> {
    if (!this._globalConfig) {
      this._globalConfig = await this.onlineSdk.fetchGlobalConfigAccount();
    }
    return this._globalConfig;
  }

  async getFeeConfig(): Promise<FeeConfig | null> {
    if (!this._feeConfig) {
      try {
        this._feeConfig = await this.onlineSdk.fetchFeeConfigAccount();
      } catch {
        // Fee config may not exist
        this._feeConfig = null;
      }
    }
    return this._feeConfig;
  }

  async fetchPool(poolAddress: string): Promise<Pool> {
    const poolKey = new PublicKey(poolAddress);
    return await this.onlineSdk.fetchPool(poolKey);
  }

  async getPoolReserves(pool: Pool): Promise<{ baseReserve: BN; quoteReserve: BN }> {
    const baseBalance = await this.solana.connection.getTokenAccountBalance(pool.poolBaseTokenAccount);
    const quoteBalance = await this.solana.connection.getTokenAccountBalance(pool.poolQuoteTokenAccount);

    return {
      baseReserve: new BN(baseBalance.value.amount),
      quoteReserve: new BN(quoteBalance.value.amount),
    };
  }

  async getPoolInfo(poolAddress: string): Promise<PoolInfo | null> {
    try {
      const pool = await this.fetchPool(poolAddress);
      const { baseReserve, quoteReserve } = await this.getPoolReserves(pool);

      const baseMintInfo = await getMintAuto(this.solana.connection, pool.baseMint);
      const quoteMintInfo = await getMintAuto(this.solana.connection, pool.quoteMint);

      const baseDecimals = baseMintInfo.decimals;
      const quoteDecimals = quoteMintInfo.decimals;

      const baseAmount = Number(baseReserve.toString()) / 10 ** baseDecimals;
      const quoteAmount = Number(quoteReserve.toString()) / 10 ** quoteDecimals;

      // Price = quoteAmount / baseAmount
      const price = baseAmount > 0 ? quoteAmount / baseAmount : 0;

      // Fee: 30 bps total (20 LP + 5 protocol + 5 creator)
      const globalConfig = await this.getGlobalConfig();
      const feeConfig = await this.getFeeConfig();

      let totalFeeBps: number;
      if (feeConfig) {
        const fees = feeConfig.flatFees;
        totalFeeBps = fees.lpFeeBps.toNumber() + fees.protocolFeeBps.toNumber() + fees.creatorFeeBps.toNumber();
      } else {
        totalFeeBps =
          globalConfig.lpFeeBasisPoints.toNumber() +
          globalConfig.protocolFeeBasisPoints.toNumber() +
          globalConfig.coinCreatorFeeBasisPoints.toNumber();
      }
      const feePct = totalFeeBps / 100; // bps -> percentage

      return {
        address: poolAddress,
        baseTokenAddress: pool.baseMint.toBase58(),
        quoteTokenAddress: pool.quoteMint.toBase58(),
        feePct,
        price,
        baseTokenAmount: baseAmount,
        quoteTokenAmount: quoteAmount,
      };
    } catch (error) {
      logger.debug(`Could not decode ${poolAddress} as PumpSwap pool: ${error}`);
      return null;
    }
  }

  async getBaseMintAccount(pool: Pool): Promise<RawMint> {
    const accountInfo = await this.solana.connection.getAccountInfo(pool.baseMint);
    if (!accountInfo) {
      throw httpErrors.notFound(`Base mint account not found: ${pool.baseMint.toBase58()}`);
    }
    return MintLayout.decode(Uint8Array.from(accountInfo.data));
  }

  async quoteSwap(
    poolAddress: string,
    baseToken: string,
    quoteToken: string,
    amount: number,
    side: 'BUY' | 'SELL',
    slippagePct: number = this.config.slippagePct,
  ): Promise<{
    amountIn: BN;
    amountOut: BN;
    minAmountOut: BN;
    maxAmountIn: BN;
    fee: number;
    inputToken: any;
    outputToken: any;
    pool: Pool;
    price: number;
  }> {
    const pool = await this.fetchPool(poolAddress);
    const { baseReserve, quoteReserve } = await this.getPoolReserves(pool);

    const globalConfig = await this.getGlobalConfig();
    const feeConfig = await this.getFeeConfig();
    const baseMintAccount = await this.getBaseMintAccount(pool);

    const baseMintInfo = await getMintAuto(this.solana.connection, pool.baseMint);
    const quoteMintInfo = await getMintAuto(this.solana.connection, pool.quoteMint);
    const baseDecimals = baseMintInfo.decimals;
    const quoteDecimals = quoteMintInfo.decimals;

    // Resolve tokens
    let resolvedBaseToken = await this.solana.getToken(baseToken);
    let resolvedQuoteToken = await this.solana.getToken(quoteToken);

    // Create fallback token info for tokens not in the list
    if (!resolvedBaseToken) {
      resolvedBaseToken = {
        address: baseToken,
        symbol: baseToken.length > 10 ? baseToken.slice(0, 6) : baseToken,
        name: baseToken.length > 10 ? baseToken.slice(0, 6) : baseToken,
        decimals: baseDecimals,
        chainId: 0,
      };
    }
    if (!resolvedQuoteToken) {
      resolvedQuoteToken = {
        address: quoteToken,
        symbol: quoteToken.length > 10 ? quoteToken.slice(0, 6) : quoteToken,
        name: quoteToken.length > 10 ? quoteToken.slice(0, 6) : quoteToken,
        decimals: quoteDecimals,
        chainId: 0,
      };
    }

    const slippage = slippagePct / 100;

    const commonParams = {
      slippage,
      baseReserve,
      quoteReserve,
      globalConfig,
      baseMintAccount,
      baseMint: pool.baseMint,
      coinCreator: pool.coinCreator,
      creator: pool.creator,
      feeConfig,
    };

    let amountIn: BN;
    let amountOut: BN;
    let minAmountOut: BN;
    let maxAmountIn: BN;

    if (side === 'SELL') {
      // Selling base for quote
      const baseAmountRaw = new BN(Math.floor(amount * 10 ** resolvedBaseToken.decimals).toString());
      const result = sellBaseInput({ ...commonParams, base: baseAmountRaw });

      amountIn = baseAmountRaw;
      amountOut = result.uiQuote;
      minAmountOut = result.minQuote;
      maxAmountIn = baseAmountRaw;
    } else {
      // Buying base with quote
      const baseAmountRaw = new BN(Math.floor(amount * 10 ** resolvedBaseToken.decimals).toString());
      const result = buyBaseInput({ ...commonParams, base: baseAmountRaw });

      amountIn = result.uiQuote;
      amountOut = baseAmountRaw;
      minAmountOut = baseAmountRaw; // exact output
      maxAmountIn = result.maxQuote;
    }

    // Calculate fee from reserves
    const totalFeeBps =
      globalConfig.lpFeeBasisPoints.toNumber() +
      globalConfig.protocolFeeBasisPoints.toNumber() +
      globalConfig.coinCreatorFeeBasisPoints.toNumber();
    const feeAmount = Number(amountIn.toString()) * (totalFeeBps / 10000);

    // Price calculation
    const baseAmount = Number(baseReserve.toString()) / 10 ** baseDecimals;
    const quoteAmount = Number(quoteReserve.toString()) / 10 ** quoteDecimals;
    const price = baseAmount > 0 ? quoteAmount / baseAmount : 0;

    const inputToken = side === 'SELL' ? resolvedBaseToken : resolvedQuoteToken;
    const outputToken = side === 'SELL' ? resolvedQuoteToken : resolvedBaseToken;

    return {
      amountIn,
      amountOut,
      minAmountOut,
      maxAmountIn,
      fee: feeAmount,
      inputToken,
      outputToken,
      pool,
      price,
    };
  }

  public async prepareWallet(walletAddress: string): Promise<{
    wallet: Keypair | PublicKey;
    isExternalSigner: boolean;
  }> {
    const isHardwareWallet = await this.solana.isHardwareWallet(walletAddress);
    const isFireblocksWallet = await this.solana.isFireblocksWallet(walletAddress);
    const isExternalSigner = isHardwareWallet || isFireblocksWallet;

    const wallet = isExternalSigner
      ? await this.solana.getPublicKey(walletAddress)
      : await this.solana.getWallet(walletAddress);

    return { wallet, isExternalSigner };
  }

  public async signTransaction(
    transaction: VersionedTransaction | Transaction,
    walletAddress: string,
    isExternalSigner: boolean,
    wallet: Keypair | PublicKey,
  ): Promise<VersionedTransaction | Transaction> {
    if (isExternalSigner) {
      logger.info(`External signer detected for ${walletAddress}. Signing via signTransactionForAddress.`);
      return await this.solana.signTransactionForAddress(walletAddress, transaction);
    } else {
      if (transaction instanceof VersionedTransaction) {
        transaction.sign([wallet as Keypair]);
      } else {
        (transaction as Transaction).sign(wallet as Keypair);
      }
      return transaction;
    }
  }
}
