import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { config } from '../config.js';

// Signed-in shoppers' carts, one DynamoDB item per account, so a cart follows its owner from phone to
// laptop. Only product ids and quantities are kept: names, prices and stock always come from Postgres.

export interface CartLine {
  productId: string;
  quantity: number;
}

export interface StoredCart {
  /** Goes up by one on every save. 0 means nothing is saved. */
  version: number;
  lines: CartLine[];
}

// An untouched cart is forgotten after 90 days.
const TTL_SECONDS = 90 * 24 * 60 * 60;
const TIMEOUT_MS = 1500;

let client: DynamoDBDocumentClient | null = null;
const dynamo = () =>
  (client ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: config.AWS_REGION, maxAttempts: 2 })));

const nowSeconds = () => Math.floor(Date.now() / 1000);

export const cartSyncEnabled = () => Boolean(config.CARTS_TABLE);

export async function readCart(uid: string): Promise<StoredCart> {
  const { Item } = await dynamo().send(
    // Consistent: a device that was just told its save was out of date must see the newer cart.
    new GetCommand({ TableName: config.CARTS_TABLE, Key: { uid }, ConsistentRead: true }),
    { abortSignal: AbortSignal.timeout(TIMEOUT_MS) },
  );
  // TTL deletion runs lazily, so an expired item can still be returned for a while.
  if (!Item || Number(Item.expiresAt) < nowSeconds()) return { version: 0, lines: [] };
  return { version: Number(Item.version), lines: Item.lines as CartLine[] };
}

/**
 * Saves the cart only if nobody saved a newer one since `baseVersion` was read, so two devices cannot
 * silently overwrite each other. Returns the new version, or null when the caller was out of date.
 */
export async function writeCart(uid: string, baseVersion: number, lines: CartLine[]): Promise<number | null> {
  const now = nowSeconds();
  const version = baseVersion + 1;
  try {
    await dynamo().send(
      new PutCommand({
        TableName: config.CARTS_TABLE,
        Item: { uid, version, lines, updatedAt: new Date().toISOString(), expiresAt: now + TTL_SECONDS },
        ConditionExpression:
          baseVersion === 0 ? 'attribute_not_exists(uid) OR expiresAt < :now' : '#version = :base',
        ...(baseVersion === 0
          ? { ExpressionAttributeValues: { ':now': now } }
          : { ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':base': baseVersion } }),
      }),
      { abortSignal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    return version;
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) return null;
    throw err;
  }
}
