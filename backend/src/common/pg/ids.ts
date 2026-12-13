import { randomBytes } from 'node:crypto';

let counter = randomBytes(3).readUIntBE(0, 3);
const processUnique = randomBytes(5);

/**
 * Generates a 24-hex, Mongo-ObjectId-compatible identifier
 * (4-byte unix seconds + 5-byte process random + 3-byte counter).
 *
 * Used for tables whose primary key historically was the Mongo `_id`
 * (`users`, `auth_sessions`, `passkey_credentials`, `stats_card_*`), so ids
 * created after the cutover stay lexically sortable by creation time and
 * format-compatible with every id migrated from MongoDB.
 */
export function newEntityId(now: Date = new Date()): string {
  const buf = Buffer.alloc(12);
  buf.writeUInt32BE(Math.floor(now.getTime() / 1000) >>> 0, 0);
  processUnique.copy(buf, 4);
  counter = (counter + 1) % 0xffffff;
  buf.writeUIntBE(counter, 9, 3);
  return buf.toString('hex');
}

/** True for a 24-character lowercase/uppercase hex id. */
export function isEntityId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]{24}$/.test(value);
}

/** Creation time encoded in an ObjectId-compatible id (null when not parseable). */
export function entityIdTimestamp(id: string): Date | null {
  if (!isEntityId(id)) {
    return null;
  }
  return new Date(parseInt(id.slice(0, 8), 16) * 1000);
}
