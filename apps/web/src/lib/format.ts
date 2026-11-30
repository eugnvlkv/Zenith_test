const moneyFormats = new Map<string, Intl.NumberFormat>();

/** Integer cents of a two-decimal currency (the plans are in USD or EUR), e.g. 1600 USD → "$16.00". */
export function formatMoney(cents: number, currency: string): string {
  let format = moneyFormats.get(currency);
  if (format === undefined) {
    format = new Intl.NumberFormat("en-US", { style: "currency", currency });
    moneyFormats.set(currency, format);
  }
  return format.format(cents / 100);
}

// Billing dates are computed by the server in UTC (a period ends at 00:00 UTC). Shown in the viewer's
// time zone, Jan 31 00:00 UTC would read "Jan 30" in New York.
const dateFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });

export function formatDate(iso: string): string {
  return dateFormat.format(new Date(iso));
}
