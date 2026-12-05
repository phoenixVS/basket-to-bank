import { formatMoney, type OrderDto } from '@fena/contracts';
import type { EmailMessage } from './mailer.ts';

/** Every interpolated value goes through this: customer/product names are untrusted input. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function shortId(id: string) {
  return id.slice(0, 8).toUpperCase();
}

export function renderOrderEmail(
  type: 'order_confirmation' | 'refund_confirmation',
  order: OrderDto,
  orderUrl: string,
  messageId: string,
): EmailMessage {
  const money = (minor: number) => formatMoney(minor, order.currency);
  const ref = shortId(order.id);
  const isRefund = type === 'refund_confirmation';
  const subject = isRefund ? `Refund processed for order ${ref}` : `Order confirmation ${ref}`;
  const intro = isRefund
    ? `We have refunded ${money(order.totals.totalMinor)} for your order ${ref}.`
    : `Thank you for your order. Your payment was successful.`;

  const lines = order.lines.map(
    (l) => `${l.quantity} × ${l.productName} @ ${money(l.unitPriceNetMinor)} = ${money(l.lineNetMinor)}` +
      (l.lineDiscountMinor ? ` (−${money(l.lineDiscountMinor)})` : ''),
  );
  const vatPct = order.totals.vatRateBps / 100;
  const summary = [
    `Subtotal (excl. VAT): ${money(order.totals.subtotalNetMinor)}`,
    ...(order.totals.discountMinor
      ? [`Discount${order.coupon ? ` (${order.coupon.code})` : ''}: −${money(order.totals.discountMinor)}`]
      : []),
    `VAT ${vatPct}%: ${money(order.totals.vatMinor)}`,
    `Total paid: ${money(order.totals.totalMinor)}`,
  ];

  const text = [
    `Hi ${order.customer.name},`,
    '',
    intro,
    '',
    `Order ${ref}`,
    ...lines,
    '',
    ...summary,
    '',
    `View your order: ${orderUrl}`,
  ].join('\n');

  const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;max-width:600px">
<p>Hi ${escapeHtml(order.customer.name)},</p>
<p>${escapeHtml(intro)}</p>
<h2 style="font-size:18px">Order ${escapeHtml(ref)}</h2>
<ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>
<p>${summary.map(escapeHtml).join('<br>')}</p>
<p><a href="${escapeHtml(orderUrl)}">View your order</a></p>
</body></html>`;

  return { to: order.customer.email, subject, text, html, messageId };
}
