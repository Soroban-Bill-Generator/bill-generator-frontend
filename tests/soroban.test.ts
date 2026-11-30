import { describe, it, expect, afterEach } from 'vitest';
import {
  normalizeInvoiceId,
  extractContractErrorCode,
  formatSorobanError,
  isSorobanConfigured,
} from '../src/lib/soroban';

const VALID_INVOICE_ID = 'a3f1'.repeat(16); // 64 hex chars = 32 bytes

describe('Soroban InvoiceRegistry helpers', () => {
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_INVOICE_REGISTRY_CONTRACT_ID;
  });

  it('normalizes and validates 32-byte on-chain invoice IDs', () => {
    expect(normalizeInvoiceId(VALID_INVOICE_ID)).toBe(VALID_INVOICE_ID);
    expect(normalizeInvoiceId(`0x${VALID_INVOICE_ID.toUpperCase()}`)).toBe(VALID_INVOICE_ID);
  });

  it('rejects invoice IDs that are not 32 bytes of hex', () => {
    expect(() => normalizeInvoiceId('')).toThrow(/32-byte hex string/);
    expect(() => normalizeInvoiceId('abcd')).toThrow(/32-byte hex string/);
    expect(() => normalizeInvoiceId('z'.repeat(64))).toThrow(/32-byte hex string/);
  });

  it('extracts InvoiceRegistry contract error codes', () => {
    expect(extractContractErrorCode('HostError: Error(Contract, #6)')).toBe(6);
    expect(extractContractErrorCode(new Error('Error(Contract, #7)'))).toBe(7);
    expect(extractContractErrorCode('Error(WasmVm, MissingValue)')).toBeNull();
    expect(extractContractErrorCode(undefined)).toBeNull();
  });

  it('maps contract errors to human-readable settlement messages', () => {
    expect(formatSorobanError('HostError: Error(Contract, #6)')).toMatch(/already been paid/i);
    expect(formatSorobanError('HostError: Error(Contract, #5)')).toMatch(/not found/i);
    expect(formatSorobanError('HostError: Error(Contract, #99)')).toBe(
      'HostError: Error(Contract, #99)'
    );
  });

  it('only reports a configured contract for a valid C-address', () => {
    expect(isSorobanConfigured()).toBe(false);
    process.env.NEXT_PUBLIC_INVOICE_REGISTRY_CONTRACT_ID = 'not-a-contract';
    expect(isSorobanConfigured()).toBe(false);
    process.env.NEXT_PUBLIC_INVOICE_REGISTRY_CONTRACT_ID = `C${'A'.repeat(55)}`;
    expect(isSorobanConfigured()).toBe(true);
  });
});
