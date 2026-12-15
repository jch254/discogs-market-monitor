import { beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.fn();

vi.mock('@aws-sdk/lib-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/lib-dynamodb')>();

  return {
    ...actual,
    DynamoDBDocumentClient: { from: () => ({ send }) },
  };
});

const loadRepository = async () => {
  vi.resetModules();
  vi.stubEnv('DYNAMODB_TABLE', 'test-table');

  return import('../src/priceAlertRepository');
};

const alerts = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    releaseId: i + 1,
    updatedAt: '2026-12-15T00:00:00.000Z',
  }));

beforeEach(() => {
  send.mockReset();
});

describe('markAlertsNotified', () => {
  it('marks every alert, running updates concurrently in batches', async () => {
    const { markAlertsNotified } = await loadRepository();
    let inFlight = 0;
    let maxInFlight = 0;

    send.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 1));
      inFlight -= 1;
    });

    await markAlertsNotified('jordy', alerts(60));

    expect(send).toHaveBeenCalledTimes(60);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(25);
  });

  it('leaves alerts that changed since they were read, without failing', async () => {
    const { markAlertsNotified } = await loadRepository();

    send.mockRejectedValueOnce(
      Object.assign(new Error('changed'), { name: 'ConditionalCheckFailedException' }),
    );

    await expect(markAlertsNotified('jordy', alerts(3))).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('fails on any other DynamoDB error so the run is visible', async () => {
    const { markAlertsNotified } = await loadRepository();

    send.mockRejectedValueOnce(
      Object.assign(new Error('boom'), { name: 'ProvisionedThroughputExceededException' }),
    );

    await expect(markAlertsNotified('jordy', alerts(3))).rejects.toThrow('boom');
  });
});
