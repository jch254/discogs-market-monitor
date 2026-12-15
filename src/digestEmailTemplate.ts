import { Price } from './discogsApi';
import { PriceAlert } from './priceAlertRepository';

// Builds the digest email body. Release titles and thumbnails come from the
// Discogs API (user-generated catalogue data), so every interpolated value is
// HTML-escaped and every URL is validated before it is rendered.

const DISCOGS_BASE_URL = 'https://www.discogs.com';

export type DigestAlert = Pick<
  PriceAlert,
  'releaseId' | 'title' | 'thumbnail' | 'previous' | 'current' | 'reasons'
>;

export const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// Only https URLs are allowed through; anything else (e.g. javascript:)
// collapses to undefined so it is simply not rendered.
const safeHttpsUrl = (value?: string): string | undefined => {
  if (!value) {
    return undefined;
  }

  try {
    const url = new URL(value);

    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
};

export const sellPageUrl = (releaseId: number): string =>
  `${DISCOGS_BASE_URL}/sell/release/${Math.trunc(Number(releaseId))}`;

// "45.00 NZD": the currency code keeps $-denominated currencies unambiguous.
export const formatPrice = (price: Price | null | undefined): string =>
  price ? `${price.value.toFixed(2)} ${price.currency}` : 'none';

const changeLines = (alert: DigestAlert): string[] => {
  const lines = [
    `For sale: ${alert.previous.numForSale} → ${alert.current.numForSale}`,
  ];

  const lowestChanged =
    formatPrice(alert.previous.lowestPrice) !== formatPrice(alert.current.lowestPrice);

  lines.push(
    lowestChanged
      ? `Lowest price: ${formatPrice(alert.previous.lowestPrice)} → ${formatPrice(
        alert.current.lowestPrice,
      )}`
      : `Lowest price: ${formatPrice(alert.current.lowestPrice)}`,
  );

  return lines;
};

const headline = (alert: DigestAlert): string => {
  const parts: string[] = [];

  if (alert.reasons.includes('more_for_sale')) {
    const added = alert.current.numForSale - alert.previous.numForSale;
    parts.push(`${added} more for sale`);
  }

  if (alert.reasons.includes('price_drop')) {
    parts.push('lowest price dropped');
  }

  return parts.join(' and ');
};

const renderAlertCard = (alert: DigestAlert): string => {
  const title = escapeHtml(alert.title);
  const url = sellPageUrl(alert.releaseId);
  const thumbnail = safeHttpsUrl(alert.thumbnail);

  const imageHtml = thumbnail
    ? `<img src="${thumbnail}" alt="${title}" width="96" height="96" style="display:block;width:96px;height:96px;object-fit:cover;border-radius:6px;border:1px solid #e0e0e0;" />`
    : '<div style="width:96px;height:96px;border-radius:6px;border:1px solid #e0e0e0;background:#f1f3f4;"></div>';

  const details = changeLines(alert)
    .map(
      line =>
        `<p style="margin:0 0 4px;font-size:14px;color:#202124;">${escapeHtml(line)}</p>`,
    )
    .join('');

  return `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border:1px solid #e8eaed;border-radius:8px;margin:0 0 16px;background:#ffffff;">
      <tr>
        <td style="padding:16px;vertical-align:top;width:96px;">${imageHtml}</td>
        <td style="padding:16px 16px 16px 0;vertical-align:top;">
          <p style="margin:0 0 4px;font-size:16px;font-weight:600;line-height:1.3;"><a href="${url}" style="color:#1a0dab;text-decoration:none;">${title}</a></p>
          <p style="margin:0 0 10px;font-size:15px;color:#0b8043;font-weight:600;">${escapeHtml(
            headline(alert),
          )}</p>
          ${details}
          <a href="${url}" style="display:inline-block;margin-top:12px;background:#333333;color:#ffffff;text-decoration:none;font-size:13px;font-weight:600;padding:8px 16px;border-radius:4px;">View copies for sale &rarr;</a>
        </td>
      </tr>
    </table>`;
};

const summary = (count: number) =>
  `${count} ${count === 1 ? 'release' : 'releases'} on your wantlist changed`;

// Most releases listed in one email. A big wantlist can change in thousands of
// places at once, which no one reads and which bloats the message past what
// mail clients will show.
export const MAX_DIGEST_RELEASES = 50;

const priceDropRatio = (alert: DigestAlert): number => {
  const before = alert.previous.lowestPrice;
  const after = alert.current.lowestPrice;

  if (!before || !after || before.currency !== after.currency || before.value <= 0) {
    return 0;
  }

  return (before.value - after.value) / before.value;
};

// Most useful first: releases that had no copies for sale, then the biggest
// price drops, then the most copies added.
export const rankAlerts = (alerts: DigestAlert[]): DigestAlert[] =>
  [...alerts].sort((a, b) => {
    const backA = a.previous.numForSale === 0 ? 1 : 0;
    const backB = b.previous.numForSale === 0 ? 1 : 0;

    if (backA !== backB) {
      return backB - backA;
    }

    const dropDiff = priceDropRatio(b) - priceDropRatio(a);

    if (dropDiff !== 0) {
      return dropDiff;
    }

    return (
      b.current.numForSale - b.previous.numForSale -
      (a.current.numForSale - a.previous.numForSale)
    );
  });

const shownAlerts = (alerts: DigestAlert[]) =>
  rankAlerts(alerts).slice(0, MAX_DIGEST_RELEASES);

const moreLine = (total: number, shown: number) => {
  const hidden = total - shown;

  return hidden > 0
    ? `${hidden} more ${hidden === 1 ? 'release' : 'releases'} changed. Check your wantlist on Discogs for the rest.`
    : '';
};

export const buildDigestHtml = (username: string, alerts: DigestAlert[]): string => {
  const shown = shownAlerts(alerts);
  const cards = shown.map(renderAlertCard).join('');
  const more = moreLine(alerts.length, shown.length);
  const moreHtml = more
    ? `<p style="margin:0 0 16px;font-size:14px;color:#5f6368;text-align:center;">${escapeHtml(more)}</p>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Discogs Wantlist Digest</title>
  </head>
  <body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#202124;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:#f5f5f5;">
      <tr>
        <td align="center" style="padding:24px 12px;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="max-width:600px;width:100%;">
            <tr>
              <td style="padding:0 0 16px;">
                <h1 style="margin:0 0 4px;font-size:20px;">Discogs Wantlist Digest</h1>
                <p style="margin:0;color:#5f6368;font-size:14px;">${escapeHtml(
                  summary(alerts.length),
                )} for <strong>${escapeHtml(username)}</strong>: more copies for sale or a lower lowest price.</p>
              </td>
            </tr>
            <tr>
              <td>${cards}${moreHtml}</td>
            </tr>
            <tr>
              <td style="padding:8px 0 0;color:#9aa0a6;font-size:12px;text-align:center;">
                Sent by Discogs Market Monitor. Tracks the number for sale and the lowest price for each wantlist release.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
};

// Plain-text fallback for clients that do not render HTML.
export const buildDigestText = (username: string, alerts: DigestAlert[]): string => {
  const lines: string[] = [
    `Discogs Wantlist Digest for ${username}`,
    `${summary(alerts.length)}: more copies for sale or a lower lowest price.`,
    '',
  ];

  const shown = shownAlerts(alerts);

  shown.forEach((alert) => {
    lines.push(`${alert.title} (${headline(alert)})`);
    lines.push(...changeLines(alert));
    lines.push(sellPageUrl(alert.releaseId));
    lines.push('');
  });

  const more = moreLine(alerts.length, shown.length);

  if (more) {
    lines.push(more);
  }

  return lines.join('\n');
};
