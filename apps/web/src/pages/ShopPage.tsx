import type { Availability, Currency } from '@fena/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { ErrorBox, money, PageTitle, Spinner } from '../components/ui';
import { api } from '../lib/api';
import { setCartQuantity, useCart } from '../lib/storage';

const AVAILABILITY: Record<Availability, { label: string; className: string }> = {
  in_stock: { label: 'In stock', className: 'text-emerald-700' },
  backorder: { label: 'Available to order', className: 'text-amber-700' },
  out_of_stock: { label: 'Out of stock', className: 'text-slate-500' },
};

export function ShopPage() {
  const [currency, setCurrency] = useState<Currency>('GBP');
  const cart = useCart();
  const products = useQuery({ queryKey: ['products', currency], queryFn: () => api.products(currency) });
  const cartCount = Object.values(cart).reduce((a, b) => a + b, 0);

  return (
    <>
      <PageTitle
        action={
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-slate-600">
              Show prices in
              <select className="input w-auto" value={currency} onChange={(e) => setCurrency(e.target.value as Currency)}>
                <option value="GBP">GBP £</option>
                <option value="EUR">EUR €</option>
              </select>
            </label>
            {cartCount > 0 && (
              <Link to="/checkout" className="btn-primary">
                Checkout ({cartCount})
              </Link>
            )}
          </div>
        }
      >
        Products
      </PageTitle>
      <p className="-mt-4 mb-6 text-sm text-slate-500">
        Prices exclude VAT. Your order is charged in your account currency, with VAT for your delivery country.
      </p>

      {products.isPending && <Spinner label="Loading products" />}
      <ErrorBox error={products.error} />

      <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {products.data?.items.map((p) => {
          const qty = cart[p.id] ?? 0;
          const purchasable = p.availability !== 'out_of_stock' && p.priceNetMinor !== null;
          const availability = AVAILABILITY[p.availability];
          return (
            <li key={p.id} className="card flex flex-col">
              <div className="mb-1 flex items-start justify-between gap-2">
                <h2 className="font-semibold">{p.name}</h2>
                {p.category && <span className="rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-600">{p.category}</span>}
              </div>
              <p className="mb-4 flex-1 text-sm text-slate-600">{p.shortDescription}</p>
              <div className="flex items-end justify-between gap-2">
                <div>
                  <p className="text-lg font-semibold">
                    {p.priceNetMinor === null ? <span className="text-sm font-normal text-slate-500">Not sold in {currency}</span> : money(p.priceNetMinor, currency)}
                  </p>
                  <p className={`text-xs ${availability.className}`}>{availability.label}</p>
                </div>
                {qty === 0 ? (
                  <button className="btn-secondary" disabled={!purchasable} onClick={() => setCartQuantity(p.id, 1)}>
                    Add to cart
                  </button>
                ) : (
                  <div className="flex items-center gap-1" aria-label={`Quantity of ${p.name}`}>
                    <button className="btn-secondary px-3" onClick={() => setCartQuantity(p.id, qty - 1)} aria-label="Decrease">
                      −
                    </button>
                    <span className="w-8 text-center tabular-nums" aria-live="polite">
                      {qty}
                    </span>
                    <button className="btn-secondary px-3" onClick={() => setCartQuantity(p.id, qty + 1)} aria-label="Increase">
                      +
                    </button>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}
