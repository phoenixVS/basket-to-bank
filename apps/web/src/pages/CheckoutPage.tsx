import { createOrderRequestSchema, type CreateOrderRequest, type QuoteDto } from '@fena/contracts';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ErrorBox, money, PageTitle } from '../components/ui';
import { api, ApiError, newIdempotencyKey } from '../lib/api';
import { clearCart, saveOrder, setCartQuantity, setCheckoutEmail, useCart, useCheckoutEmail } from '../lib/storage';

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function CheckoutPage() {
  const cart = useCart();
  const storedEmail = useCheckoutEmail();
  const [email, setEmail] = useState(storedEmail);
  const [coupon, setCoupon] = useState('');
  const navigate = useNavigate();

  const items = useMemo(
    () => Object.entries(cart).map(([productId, quantity]) => ({ productId, quantity })),
    [cart],
  );
  const request: CreateOrderRequest = { email, items, ...(coupon.trim() ? { couponCode: coupon.trim() } : {}) };
  // Debounce a string (stable identity) so typing does not fire a quote request per keystroke.
  const debouncedJson = useDebounced(JSON.stringify(request), 400);
  const debounced = useMemo(() => JSON.parse(debouncedJson) as CreateOrderRequest, [debouncedJson]);
  const valid = createOrderRequestSchema.safeParse(debounced).success;

  // Product names for the summary before a quote is available (currency-independent).
  const products = useQuery({ queryKey: ['products', 'GBP'], queryFn: () => api.products('GBP') });
  const nameOf = (id: string) => products.data?.items.find((p) => p.id === id)?.name ?? id;

  const quote = useQuery({
    queryKey: ['quote', debounced],
    queryFn: () => api.quote(debounced),
    enabled: valid,
    placeholderData: keepPreviousData,
    retry: false,
  });

  // One idempotency key per distinct order attempt: retries of the same request (double click,
  // network error) reuse it, so they can never create a second order.
  const attempt = useRef<{ body: string; key: string } | null>(null);
  const placeOrder = useMutation({
    mutationFn: (body: CreateOrderRequest) => {
      const serialized = JSON.stringify(body);
      if (attempt.current?.body !== serialized) attempt.current = { body: serialized, key: newIdempotencyKey() };
      return api.createOrder(body, attempt.current.key);
    },
    onSuccess: ({ order, accessToken }) => {
      saveOrder({ id: order.id, token: accessToken, createdAt: order.createdAt });
      setCheckoutEmail(email.trim());
      clearCart();
      navigate(`/orders/${order.id}`);
    },
  });

  if (items.length === 0) {
    return (
      <>
        <PageTitle>Checkout</PageTitle>
        <div className="card text-center">
          <p className="text-slate-600">Your cart is empty.</p>
          <Link to="/" className="btn-primary mt-4">
            Browse products
          </Link>
        </div>
      </>
    );
  }

  const quoteError = quote.error instanceof ApiError ? quote.error : null;

  return (
    <>
      <PageTitle>Checkout</PageTitle>
      <div className="grid gap-6 lg:grid-cols-5">
        <form
          className="card space-y-4 lg:col-span-2"
          onSubmit={(e) => {
            e.preventDefault();
            placeOrder.mutate(request);
          }}
          noValidate
        >
          <div>
            <label className="label" htmlFor="email">
              Email address
            </label>
            <input
              id="email"
              type="email"
              autoComplete="email"
              className="input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              maxLength={254}
              required
            />
            <p className="mt-1 text-xs text-slate-500">We use the account linked to this email for currency, delivery country and coupons.</p>
          </div>
          <div>
            <label className="label" htmlFor="coupon">
              Coupon code <span className="font-normal text-slate-500">(optional)</span>
            </label>
            <input
              id="coupon"
              className="input uppercase"
              value={coupon}
              onChange={(e) => setCoupon(e.target.value)}
              maxLength={64}
              autoComplete="off"
            />
          </div>

          <ErrorBox error={placeOrder.error ?? quoteError} />

          <button type="submit" className="btn-primary w-full" disabled={!valid || placeOrder.isPending || !!quoteError || !quote.data}>
            {placeOrder.isPending ? 'Placing order…' : quote.data ? `Place order · ${money(quote.data.totals.totalMinor, quote.data.currency)}` : 'Place order'}
          </button>
          <p className="text-xs text-slate-500">Stock is reserved for 10 minutes while you complete payment.</p>
        </form>

        <section className="card lg:col-span-3" aria-labelledby="summary-heading" aria-busy={quote.isFetching}>
          <h2 id="summary-heading" className="mb-4 font-semibold">
            Order summary
          </h2>
          <ul className="mb-4 divide-y divide-slate-100">
            {items.map((item) => {
              const line = quote.data?.lines.find((l) => l.productId === item.productId);
              return (
                <li key={item.productId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span className="min-w-0 flex-1 truncate text-sm">{line?.productName ?? nameOf(item.productId)}</span>
                  <div className="flex items-center gap-1">
                    <button type="button" className="btn-secondary px-2 py-1" aria-label="Decrease" onClick={() => setCartQuantity(item.productId, item.quantity - 1)}>
                      −
                    </button>
                    <span className="w-6 text-center text-sm tabular-nums">{item.quantity}</span>
                    <button type="button" className="btn-secondary px-2 py-1" aria-label="Increase" onClick={() => setCartQuantity(item.productId, item.quantity + 1)}>
                      +
                    </button>
                  </div>
                  <span className="w-24 text-right text-sm tabular-nums">
                    {line ? money(line.lineNetMinor, quote.data!.currency) : '—'}
                  </span>
                </li>
              );
            })}
          </ul>
          {quote.data && !quoteError ? (
            <Totals quote={quote.data} />
          ) : (
            <p className="text-sm text-slate-500">
              {quoteError ? 'Resolve the issue on the left to see your total.' : 'Enter your email to see prices, VAT and the total.'}
            </p>
          )}
        </section>
      </div>
    </>
  );
}

export function Totals({ quote, paidLabel = 'Total payable' }: { quote: QuoteDto; paidLabel?: string }) {
  const m = (v: number) => money(v, quote.currency);
  const { totals } = quote;
  return (
    <dl className="space-y-1 text-sm">
      <div className="flex justify-between">
        <dt className="text-slate-600">Subtotal (excl. VAT)</dt>
        <dd className="tabular-nums">{m(totals.subtotalNetMinor)}</dd>
      </div>
      {totals.discountMinor > 0 && (
        <div className="flex justify-between text-emerald-700">
          <dt>
            Discount {quote.coupon && `(${quote.coupon.code}, ${quote.coupon.discountPercentage}%${quote.coupon.category ? ` on ${quote.coupon.category}` : ''})`}
          </dt>
          <dd className="tabular-nums">−{m(totals.discountMinor)}</dd>
        </div>
      )}
      <div className="flex justify-between">
        <dt className="text-slate-600">
          VAT {totals.vatRateBps / 100}% ({quote.deliveryCountry})
        </dt>
        <dd className="tabular-nums">{m(totals.vatMinor)}</dd>
      </div>
      <div className="flex justify-between border-t border-slate-200 pt-2 text-base font-semibold">
        <dt>{paidLabel}</dt>
        <dd className="tabular-nums">{m(totals.totalMinor)}</dd>
      </div>
    </dl>
  );
}
