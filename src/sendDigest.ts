import { Context } from 'aws-lambda';
import { sendWantlistDigestEmail } from './emailClient';
import { SendDigestEvent } from './interfaces';
import { logEvent } from './log';
import { getUnnotifiedAlerts, markAlertsNotified } from './priceAlertRepository';

// Final step of the workflow. Notification is driven entirely by un-notified
// PriceAlert rows, then those rows are marked notified. One aggregated email
// per run, and the mark-notified step makes repeated runs idempotent.
//
// Ordering is load-bearing: alerts are marked notified strictly AFTER Resend
// confirms the send. A failed send throws, the Lambda fails, Step Functions
// retries, and every alert is still un-notified, so nothing is dropped. If the
// send succeeds but marking fails, a retry re-emails the same alerts
// (duplicate digest) rather than ever losing one - the safe direction.
export async function handler(event: SendDigestEvent, context: Context) {
  const { username, destinationEmail } = event;

  const alerts = await getUnnotifiedAlerts(username);

  if (alerts.length === 0) {
    console.log('NO MARKETPLACE CHANGES, SKIPPING DIGEST', { username });

    return { sent: false, alertCount: 0 };
  }

  logEvent('digest_send_attempted', {
    userId: username,
    alertCount: alerts.length,
    lambdaRequestId: context?.awsRequestId,
  });

  let resendId: string | undefined;

  try {
    const { id } = await sendWantlistDigestEmail(destinationEmail, username, alerts);

    resendId = id;
  } catch (error: any) {
    logEvent('digest_send_failed', {
      userId: username,
      alertCount: alerts.length,
      errorType: 'email_send',
      resendErrorName: error?.resendErrorName,
      lambdaRequestId: context?.awsRequestId,
    });

    // Fail the Lambda so Step Functions retries; alerts stay un-notified.
    throw error;
  }

  logEvent('digest_send_succeeded', {
    userId: username,
    alertCount: alerts.length,
    resendId,
    lambdaRequestId: context?.awsRequestId,
  });

  await markAlertsNotified(username, alerts);

  logEvent('digest_mark_notified_succeeded', {
    userId: username,
    alertCount: alerts.length,
    lambdaRequestId: context?.awsRequestId,
  });

  return { sent: true, alertCount: alerts.length };
}
