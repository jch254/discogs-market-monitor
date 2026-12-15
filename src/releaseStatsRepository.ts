import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';
import { Price } from './discogsApi';
import { MarketReference } from './marketChange';

// ReleaseStats: the last marketplace snapshot seen for one wantlist release.
// Lives in the shared single table:
//   PK = USER#<userId>   SK = RELEASE#<releaseId>
// Rows written by the retired sell-page scraper used the same key but carry
// lastSeenListingIds and no numForSale; they read as "no baseline yet" and are
// overwritten on the next check.
const TABLE_NAME = process.env.DYNAMODB_TABLE || '';

// Releases checked within this window are skipped, so a Step Functions retry
// of a chunk (or a signup-triggered run close to a scheduled one) doesn't spend
// API budget on releases it has just checked.
const RECENTLY_CHECKED_MS =
  Number(process.env.RECENTLY_CHECKED_MS) || 60 * 60 * 1000;

// TTL so rows for releases no longer in a wantlist self-expire.
const STATE_TTL_MS =
  Number(process.env.STATE_TTL_MS) || 30 * 24 * 60 * 60 * 1000;

export interface ReleaseStats {
  userId: string;
  releaseId: string;
  numForSale?: number;
  lowestPrice?: Price | null;
  // Recent peak count and low price that new snapshots are compared against.
  // Absent on rows written before it existed; seeded from the snapshot then.
  reference?: MarketReference;
  lastCheckedAt?: string;
}

const pk = (userId: string) => `USER#${userId}`;
const sk = (releaseId: string | number) => `RELEASE#${releaseId}`;

let docClient: DynamoDBDocumentClient | undefined;

const getDocClient = () => {
  if (!docClient) {
    docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    });
  }

  return docClient;
};

export const isStatsStoreEnabled = () => TABLE_NAME !== '';

export const getReleaseStats = async (
  userId: string,
  releaseId: number,
): Promise<ReleaseStats | undefined> => {
  if (!isStatsStoreEnabled()) {
    return undefined;
  }

  const { Item } = await getDocClient().send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: pk(userId), SK: sk(releaseId) },
    }),
  );

  return Item as ReleaseStats | undefined;
};

export const putReleaseStats = async (input: {
  userId: string;
  releaseId: number;
  numForSale: number;
  lowestPrice: Price | null;
  reference?: MarketReference;
}): Promise<void> => {
  if (!isStatsStoreEnabled()) {
    return;
  }

  const now = new Date();

  await getDocClient().send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: pk(input.userId),
        SK: sk(input.releaseId),
        userId: input.userId,
        releaseId: String(input.releaseId),
        numForSale: input.numForSale,
        lowestPrice: input.lowestPrice,
        reference: input.reference,
        lastCheckedAt: now.toISOString(),
        ttl: Math.floor((now.getTime() + STATE_TTL_MS) / 1000),
      },
    }),
  );
};

export const hasBaseline = (
  stats: ReleaseStats | undefined,
): stats is ReleaseStats & { numForSale: number } =>
  typeof stats?.numForSale === 'number';

export const wasCheckedRecently = (
  stats: ReleaseStats | undefined,
  now = Date.now(),
): boolean => {
  if (!hasBaseline(stats) || !stats.lastCheckedAt) {
    return false;
  }

  return now - new Date(stats.lastCheckedAt).getTime() < RECENTLY_CHECKED_MS;
};
