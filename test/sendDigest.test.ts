import { Context } from 'aws-lambda';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sendWantlistDigestEmail, EmailSendError } from '../src/emailClient';
import {
  getUnnotifiedAlerts,
  markAlertsNotified,
} from '../src/priceAlertRepository';
import { handler } from '../src/sendDigest';

vi.mock('../src/emailClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/emailClient')>();

  return {
    EmailSendError: actual.EmailSendError,
    sendWantlistDigestEmail: vi.fn(),
    sendRegistrationConfirmationEmail: vi.fn(),
  };
});

vi.mock('../src/priceAlertRepository', () => ({
  getUnnotifiedAlerts: vi.fn(),
  markAlertsNotified: vi.fn(async () => undefined),
}));

const mockedSend = vi.mocked(sendWantlistDigestEmail);
const mockedGetUnnotified = vi.mocked(getUnnotifiedAlerts);
const mockedMarkNotified = vi.mocked(markAlertsNotified);

const event = {
  username: 'jordy',
  destinationEmail: 'private-address@example.com',
};

const context = { awsRequestId: 'req-1' } as Context;

const alertRow = (releaseId: number): any => ({
  userId: 'jordy',
  releaseId,
  title: 'Khruangbin - Texas Sun',
  previous: { numForSale: 2, lowestPrice: { value: 40, currency: 'NZD' } },
  current: { numForSale: 3, lowestPrice: { value: 40, currency: 'NZD' } },
  reasons: ['more_for_sale'],
  notified: false,
  detectedAt: '2026-12-03T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:00.000Z',
});

beforeEach(() => {
  vi.clearAllMocks();
  mockedSend.mockResolvedValue({ id: 'resend-123' });
});

describe('sendDigest handler', () => {
  it('skips sending when there are no un-notified alerts', async () => {
    mockedGetUnnotified.mockResolvedValue([]);

    await expect(handler(event, context)).resolves.toEqual({
      sent: false,
      alertCount: 0,
    });

    expect(mockedSend).not.toHaveBeenCalled();
    expect(mockedMarkNotified).not.toHaveBeenCalled();
  });

  it('marks alerts notified only after a confirmed successful send', async () => {
    const alerts = [alertRow(1), alertRow(2)];
    mockedGetUnnotified.mockResolvedValue(alerts);

    await handler(event, context);

    expect(mockedSend).toHaveBeenCalledWith(event.destinationEmail, 'jordy', alerts);
    expect(mockedMarkNotified).toHaveBeenCalledWith('jordy', alerts);
    expect(mockedSend.mock.invocationCallOrder[0]).toBeLessThan(
      mockedMarkNotified.mock.invocationCallOrder[0],
    );
  });

  it('does not mark alerts notified when the send fails, and fails the Lambda', async () => {
    mockedGetUnnotified.mockResolvedValue([alertRow(1)]);
    mockedSend.mockRejectedValue(new EmailSendError('digest', 'application_error'));

    await expect(handler(event, context)).rejects.toThrow(EmailSendError);

    expect(mockedMarkNotified).not.toHaveBeenCalled();
  });

  it('a retry after a successful run sends nothing new (idempotent)', async () => {
    mockedGetUnnotified.mockResolvedValueOnce([alertRow(1)]);

    await handler(event, context);

    mockedGetUnnotified.mockResolvedValueOnce([]);

    await handler(event, context);

    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(mockedMarkNotified).toHaveBeenCalledTimes(1);
  });
});
