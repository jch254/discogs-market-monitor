import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { Price } from './discogsApi';
import { detectChange, AlertReason, MarketSnapshot } from './marketChange';

// PriceAlert: the notification ledger. At most one row per (user, release):
//   PK = USER#<userId>   SK = ALERT#<releaseId>
// While an alert is un-notified, `previous` stays pinned to the snapshot the
// user last heard about and `current` tracks the latest check, so several
// changes between digests collapse into one line. If the release drifts back
// (e.g. the extra copy sells before the digest goes out) the alert is dropped.
const TABLE_NAME = process.env.DYNAMODB_TABLE || '';

const ALERT_TTL_MS =
  Number(process.env.ALERT_TTL_MS) || 30 * 24 * 60 * 60 * 1000;

export interface PriceAlert {
  userId: string;
  releaseId: number;
  title: string;
  thumbnail?: string;
  previous: MarketSnapshot;
  current: MarketSnapshot;
  reasons: AlertReason[];
  notified: boolean;
  detectedAt: string;
  updatedAt: string;
  notifiedAt?: string;
}

const pk = (userId: string) => `USER#${userId}`;
const sk = (releaseId: number) => `ALERT#${releaseId}`;

let docClient: DynamoDBDocumentClient | undefined;

const getDocClient = () => {
  if (!docClient) {
    docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    });
  }

  return docClient;
};

export const isAlertStoreEnabled = () => TABLE_NAME !== '';

// Records (or refreshes) the alert for a release whose snapshot changed.
// Returns the reasons now pending for that release (empty when the change
// cancelled out an earlier un-notified one).
export const recordChange = async (input: {
  userId: string;
  releaseId: number;
  title: string;
  thumbnail?: string;
  previous: MarketSnapshot;
  current: { numForSale: number; lowestPrice: Price | null };
}): Promise<AlertReason[]> => {
  if (!isAlertStoreEnabled()) {
    return [];
  }

  const key = { PK: pk(input.userId), SK: sk(input.releaseId) };

  const { Item } = await getDocClient().send(
    new GetCommand({ TableName: TABLE_NAME, Key: key }),
  );

  const pending = Item && Item.notified === false ? (Item as PriceAlert) : undefined;
  const previous = pending ? pending.previous : input.previous;
  const reasons = detectChange(previous, input.current);

  if (reasons.length === 0) {
    if (pending) {
      await getDocClient().send(
        new DeleteCommand({ TableName: TABLE_NAME, Key: key }),
      );
    }

    return [];
  }

  const now = new Date();
  const nowIso = now.toISOString();

  await getDocClient().send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        ...key,
        userId: input.userId,
        releaseId: input.releaseId,
        title: input.title,
        thumbnail: input.thumbnail,
        previous,
        current: input.current,
        reasons,
        notified: false,
        detectedAt: pending?.detectedAt ?? nowIso,
        updatedAt: nowIso,
        ttl: Math.floor((now.getTime() + ALERT_TTL_MS) / 1000),
      },
    }),
  );

  return reasons;
};

export const getUnnotifiedAlerts = async (
  userId: string,
): Promise<PriceAlert[]> => {
  if (!isAlertStoreEnabled()) {
    return [];
  }

  const alerts: PriceAlert[] = [];
  let exclusiveStartKey: Record<string, any> | undefined;

  do {
    const result = await getDocClient().send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
        FilterExpression: '#notified = :false',
        ExpressionAttributeNames: { '#notified': 'notified' },
        ExpressionAttributeValues: {
          ':pk': pk(userId),
          ':sk': 'ALERT#',
          ':false': false,
        },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );

    alerts.push(...((result.Items as PriceAlert[]) ?? []));
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);

  return alerts;
};

const MARK_NOTIFIED_CONCURRENCY = 25;

const markOneNotified = async (
  userId: string,
  alert: Pick<PriceAlert, 'releaseId' | 'updatedAt'>,
  notifiedAt: string,
): Promise<void> => {
  try {
    await getDocClient().send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: pk(userId), SK: sk(alert.releaseId) },
        UpdateExpression: 'SET #notified = :true, notifiedAt = :notifiedAt',
        ConditionExpression: 'updatedAt = :updatedAt',
        ExpressionAttributeNames: { '#notified': 'notified' },
        ExpressionAttributeValues: {
          ':true': true,
          ':notifiedAt': notifiedAt,
          ':updatedAt': alert.updatedAt,
        },
      }),
    );
  } catch (error: any) {
    if (error?.name !== 'ConditionalCheckFailedException') {
      throw error;
    }
  }
};

// Marks the emailed alerts notified. Conditional on updatedAt so an alert that
// changed after it was read (and so wasn't in this email) stays pending.
//
// A big wantlist can produce thousands of alerts in one run, and one update at
// a time outlasted the Lambda timeout, so updates go out in parallel batches.
export const markAlertsNotified = async (
  userId: string,
  alerts: Pick<PriceAlert, 'releaseId' | 'updatedAt'>[],
): Promise<void> => {
  if (!isAlertStoreEnabled()) {
    return;
  }

  const notifiedAt = new Date().toISOString();

  for (let start = 0; start < alerts.length; start += MARK_NOTIFIED_CONCURRENCY) {
    await Promise.all(
      alerts
        .slice(start, start + MARK_NOTIFIED_CONCURRENCY)
        .map(alert => markOneNotified(userId, alert, notifiedAt)),
    );
  }
};
