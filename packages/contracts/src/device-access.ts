import { z } from 'zod';

/** Device access has its own transport. No financial or fulfillment command can enter it. */
/**
 * `pos`: a cash desk on its own monoblock (02.12.2026). Unlike the kitchen modes it never becomes a
 * managed terminal on the edge: the code only admits the monoblock to the LAN gateway (its own
 * key, see PosPairRequestSchema) and creates its desk terminal; PIN login stays as before.
 */
export const TerminalModeSchema = z.enum(['prep', 'assembly', 'display', 'pos']);
export type TerminalMode = z.infer<typeof TerminalModeSchema>;
/** Kitchen screens pair and sign in with their own mode; a `pos` code is never accepted there. */
export const KitchenTerminalModeSchema = z.enum(['prep', 'assembly', 'display']);
export type KitchenTerminalMode = z.infer<typeof KitchenTerminalModeSchema>;
const uuid = z.uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const generation = z.number().int().positive().max(2147483646);
export const DeviceAccessCommandSchema = z
  .strictObject({
    commandId: uuid,
    branchId: uuid,
    edgeDeviceId: uuid,
    terminalId: uuid,
    mode: TerminalModeSchema,
    name: z.string().trim().min(1).max(120),
    generation,
    action: z.enum(['pair', 'revoke']),
    codeHash: hash.nullable(),
    issuedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  })
  .refine((v) => (v.action === 'pair') === (v.codeHash !== null))
  .refine(
    (v) =>
      Date.parse(v.expiresAt) > Date.parse(v.issuedAt) &&
      Date.parse(v.expiresAt) - Date.parse(v.issuedAt) <= 600_000,
  );
export type DeviceAccessCommand = z.infer<typeof DeviceAccessCommandSchema>;
export const DeviceAccessReceiptSchema = z.strictObject({
  commandId: uuid,
  terminalId: uuid,
  generation,
  state: z.enum(['applied', 'paired', 'expired', 'rejected']),
});
export type DeviceAccessReceipt = z.infer<typeof DeviceAccessReceiptSchema>;
/** Resets only the existing shared kitchen identity. Never creates staff or changes PINs. */
export const KitchenPasswordResetCommandSchema = z
  .strictObject({
    commandId: uuid,
    branchId: uuid,
    edgeDeviceId: uuid,
    login: z.literal('kitchen'),
    codeHash: hash,
    issuedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  })
  .refine(
    (v) =>
      Date.parse(v.expiresAt) > Date.parse(v.issuedAt) &&
      Date.parse(v.expiresAt) - Date.parse(v.issuedAt) <= 600_000,
  );
export type KitchenPasswordResetCommand = z.infer<typeof KitchenPasswordResetCommandSchema>;
export const KitchenPasswordResetReceiptSchema = z.strictObject({
  commandId: uuid,
  state: z.enum(['applied', 'used', 'expired', 'rejected']),
});
export type KitchenPasswordResetReceipt = z.infer<typeof KitchenPasswordResetReceiptSchema>;
export const DevicePresenceObservationSchema = z.strictObject({
  terminalId: uuid,
  generation,
  ageMs: z.number().int().min(0).max(86_400_000),
});
/** What an edge understands. Absent (an older edge): no `pos` command is sent to it. */
export const DeviceAccessCapabilitySchema = z.enum(['pos']);
export const DeviceAccessExchangeSchema = z.strictObject({
  protocolVersion: z.literal(1),
  capabilities: z.array(DeviceAccessCapabilitySchema).max(8).optional(),
  observations: z.array(DevicePresenceObservationSchema).max(200).default([]),
  receipts: z.array(DeviceAccessReceiptSchema).max(50),
  resetReceipts: z.array(KitchenPasswordResetReceiptSchema).max(50).default([]),
});
export const DeviceAccessExchangeResponseSchema = z.strictObject({
  branchId: uuid,
  edgeDeviceId: uuid,
  commands: z.array(DeviceAccessCommandSchema).max(25),
  acknowledged: z.array(DeviceAccessReceiptSchema).max(50),
  resetCommands: z.array(KitchenPasswordResetCommandSchema).max(25).default([]),
  resetAcknowledged: z.array(KitchenPasswordResetReceiptSchema).max(50).default([]),
});
// 128 random bits, grouped for manual entry. A hash does not make a short numeric code safe.
export const TerminalPairRequestSchema = z.strictObject({
  mode: KitchenTerminalModeSchema.optional(),
  code: z
    .string()
    .max(39)
    .transform((v) => v.replaceAll('-', '').toLowerCase())
    .pipe(z.string().regex(/^[a-f0-9]{32}$/)),
});
const lanKeySha256 = hash;
/**
 * A cash desk proves the code over a connection it does not trust yet: the edge answers, for each
 * code waiting for a desk, HMAC-SHA256(key = SHA-256(code), POS_PAIR_PROOF_LABEL | gateway
 * certificate SHA-256 | nonce). The desk keeps the certificate only when one proof matches its own
 * computation, so a server that does not know the code cannot pass for the point.
 */
export const POS_PAIR_PROOF_LABEL = 'pickchick-pos-pair-v1';
export const PosPairProofRequestSchema = z.strictObject({ nonce: hash });
export const PosPairProofResponseSchema = z.strictObject({
  proofs: z.array(hash).max(10),
});
/** The desk sends the code and the SHA-256 of a LAN key it made itself; the key never leaves it. */
export const PosPairRequestSchema = z.strictObject({
  code: TerminalPairRequestSchema.shape.code,
  lanKeySha256,
});
export const PosPairCredentialSchema = z.strictObject({
  terminalId: uuid,
  branchId: uuid,
  name: z.string().min(1).max(120),
});
export type PosPairCredential = z.infer<typeof PosPairCredentialSchema>;
export const TerminalCredentialSchema = z.strictObject({
  terminalId: uuid,
  branchId: uuid,
  mode: KitchenTerminalModeSchema,
  generation,
  terminalKey: hash,
});
export type TerminalCredential = z.infer<typeof TerminalCredentialSchema>;
