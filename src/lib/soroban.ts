/**
 * Soroban InvoiceRegistry Settlement Layer
 *
 * Builds, simulates and submits real Soroban contract invocations of
 * `pay_invoice(payer, invoice_id)` against the deployed InvoiceRegistry
 * contract. SEP-41 token payments settle atomically inside the contract;
 * the frontend never marks an invoice as paid on its own.
 */

import { Buffer } from 'buffer';
import {
  Address,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';

const DEFAULT_SOROBAN_RPC_URL = 'https://soroban-testnet.stellar.org';
const MAX_POLL_ATTEMPTS = 20;
const POLL_INTERVAL_MS = 1000;

export const SOROBAN_RPC_URL =
  process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || DEFAULT_SOROBAN_RPC_URL;

export const SOROBAN_NETWORK_PASSPHRASE =
  process.env.NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE || 'Test SDF Network ; September 2015';

/**
 * Contract error codes exposed by the InvoiceRegistry (see CONTRACT_SPEC.md).
 */
const CONTRACT_ERROR_MESSAGES: Record<number, string> = {
  1: 'Contract is already initialized.',
  2: 'Contract has not been initialized yet.',
  3: 'Caller is not authorized to perform this action.',
  4: 'An invoice with this ID already exists on-chain.',
  5: 'Invoice was not found in the on-chain registry.',
  6: 'Invoice has already been paid on-chain.',
  7: 'Invoice has been cancelled on-chain.',
};

let cachedServer: rpc.Server | null = null;

export function getSorobanServer(): rpc.Server {
  if (!cachedServer) {
    cachedServer = new rpc.Server(SOROBAN_RPC_URL, {
      allowHttp: SOROBAN_RPC_URL.startsWith('http://'),
    });
  }
  return cachedServer;
}

export function getInvoiceRegistryContractId(): string {
  const contractId = (process.env.NEXT_PUBLIC_INVOICE_REGISTRY_CONTRACT_ID || '').trim();
  if (!contractId) {
    throw new Error(
      'NEXT_PUBLIC_INVOICE_REGISTRY_CONTRACT_ID is not configured. Set it to the deployed InvoiceRegistry contract address before accepting Soroban payments.'
    );
  }
  return contractId;
}

export function isSorobanConfigured(): boolean {
  const contractId = (process.env.NEXT_PUBLIC_INVOICE_REGISTRY_CONTRACT_ID || '').trim();
  return /^C[A-Z2-7]{55}$/.test(contractId);
}

function hexToBytes32(hex: string): Buffer {
  return Buffer.from(hex.replace(/^0x/i, ''), 'hex');
}

/**
 * Canonicalizes the 32-byte invoice identifier anchored by the backend/contract.
 */
export function normalizeInvoiceId(invoiceId: string): string {
  const clean = (invoiceId || '').trim().replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error(
      `Invalid on-chain invoice ID "${invoiceId || ''}". Expected a 32-byte hex string (64 hex characters) exactly as anchored by the InvoiceRegistry contract.`
    );
  }
  return clean;
}

/**
 * Extracts the InvoiceRegistry contract error code from a simulation or
 * submission failure, e.g. "HostError: Error(Contract, #6)".
 */
export function extractContractErrorCode(error: unknown): number | null {
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error
      ? error.message
      : error
      ? JSON.stringify(error)
      : '';
  const match = message.match(/Error\(Contract,\s*#(\d+)\)/);
  return match ? Number(match[1]) : null;
}

export function formatSorobanError(error: unknown): string {
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error
      ? error.message
      : error
      ? JSON.stringify(error)
      : 'Unknown Soroban failure.';

  const code = extractContractErrorCode(message);
  if (code !== null && CONTRACT_ERROR_MESSAGES[code]) {
    return `${CONTRACT_ERROR_MESSAGES[code]} (contract error #${code})`;
  }

  return message;
}

export interface BuildPayInvoiceParams {
  payerAddress: string;
  invoiceId: string;
  contractId?: string;
}

export interface PreparedSorobanTransaction {
  xdr: string;
  minResourceFee: string;
}

/**
 * Builds and simulates a `pay_invoice(payer, invoice_id)` invocation.
 * Simulation supplies the Soroban footprint and resource fee, so the wallet
 * only ever signs a transaction that has already been accepted by the network.
 */
export async function buildPayInvoiceTx(
  params: BuildPayInvoiceParams
): Promise<PreparedSorobanTransaction> {
  const contractId = params.contractId || getInvoiceRegistryContractId();
  const invoiceId = normalizeInvoiceId(params.invoiceId);
  const server = getSorobanServer();

  let account;
  try {
    account = await server.getAccount(params.payerAddress);
  } catch {
    throw new Error(
      `Payer account (${params.payerAddress}) is not funded on the configured Stellar network, so its Soroban sequence number cannot be loaded.`
    );
  }

  const contract = new Contract(contractId);
  const payerScVal = new Address(params.payerAddress).toScVal();
  const invoiceIdScVal = xdr.ScVal.scvBytes(hexToBytes32(invoiceId));

  const transaction = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: SOROBAN_NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call('pay_invoice', payerScVal, invoiceIdScVal))
    .setTimeout(300)
    .build();

  let simulation: rpc.Api.SimulateTransactionResponse;
  try {
    simulation = await server.simulateTransaction(transaction);
  } catch (err: unknown) {
    throw new Error(`Soroban RPC simulation failed: ${formatSorobanError(err)}`);
  }

  if (rpc.Api.isSimulationError(simulation)) {
    throw new Error(
      `The InvoiceRegistry rejected pay_invoice during simulation: ${formatSorobanError(
        simulation.error
      )}`
    );
  }

  if (!rpc.Api.isSimulationSuccess(simulation)) {
    throw new Error('Soroban RPC returned an unexpected simulation result for pay_invoice.');
  }

  const prepared = rpc.assembleTransaction(transaction, simulation).build();

  return {
    xdr: prepared.toXDR(),
    minResourceFee: simulation.minResourceFee || '0',
  };
}

export interface SorobanSubmitResult {
  txHash: string;
  ledger: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Submits a signed Soroban transaction and polls `getTransaction` until it
 * reaches ledger finality (SUCCESS or FAILED).
 */
export async function submitSignedSorobanTx(signedXdr: string): Promise<SorobanSubmitResult> {
  const server = getSorobanServer();
  const transaction = TransactionBuilder.fromXDR(signedXdr, SOROBAN_NETWORK_PASSPHRASE);

  let sendResponse: rpc.Api.SendTransactionResponse;
  try {
    sendResponse = await server.sendTransaction(transaction);
  } catch (err: unknown) {
    throw new Error(`Soroban RPC rejected the signed transaction: ${formatSorobanError(err)}`);
  }

  if (sendResponse.status === 'ERROR') {
    throw new Error(
      `Soroban RPC returned an error for pay_invoice: ${formatSorobanError(
        sendResponse.errorResult
      )}`
    );
  }

  if (sendResponse.status === 'TRY_AGAIN_LATER') {
    throw new Error(
      'Soroban RPC is temporarily congested (TRY_AGAIN_LATER). Please retry the settlement in a moment.'
    );
  }

  const txHash = sendResponse.hash;

  for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
    const result = await server.getTransaction(txHash);

    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { txHash, ledger: result.ledger ?? 0 };
    }

    if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(
        `Soroban transaction ${txHash} failed on-chain: ${formatSorobanError(
          result.resultXdr
        )}`
      );
    }

    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(
    `Soroban transaction ${txHash} was submitted but did not reach finality within ${
      (MAX_POLL_ATTEMPTS * POLL_INTERVAL_MS) / 1000
    } seconds. Verify it on stellar.expert and retry verification.`
  );
}

export interface SorobanHealth {
  status: 'operational' | 'degraded' | 'unreachable';
  latestLedger?: number;
  message?: string;
}

/**
 * Live RPC diagnostic used by the settings screen.
 */
export async function checkSorobanHealth(): Promise<SorobanHealth> {
  const server = getSorobanServer();

  try {
    const health = await server.getHealth();
    if (health.status !== 'healthy') {
      return { status: 'degraded', message: health.status };
    }

    const latest = await server.getLatestLedger();
    return { status: 'operational', latestLedger: latest.sequence };
  } catch (err: unknown) {
    return { status: 'unreachable', message: formatSorobanError(err) };
  }
}
