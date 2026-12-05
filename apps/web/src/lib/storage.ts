/**
 * Browser persistence. Order access tokens are kept in localStorage so "My orders" works
 * without customer accounts (out of scope). Trade-off: readable by any script on this origin,
 * so XSS must be prevented (React escaping, no dangerouslySetInnerHTML, CSP in production).
 * The admin key is kept in sessionStorage only (cleared when the tab closes).
 */
import { useSyncExternalStore } from 'react';

export interface SavedOrder {
  id: string;
  token: string;
  createdAt: string;
}

function read<T>(storage: Storage, key: string, fallback: T): T {
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  window.addEventListener('storage', l);
  return () => {
    listeners.delete(l);
    window.removeEventListener('storage', l);
  };
};

const cache = new Map<string, { raw: string | null; value: unknown }>();
function useStored<T>(storage: Storage, key: string, fallback: T): T {
  return useSyncExternalStore(subscribe, () => {
    const raw = storage.getItem(key);
    const hit = cache.get(key);
    if (hit && hit.raw === raw) return hit.value as T;
    const value = read(storage, key, fallback);
    cache.set(key, { raw, value });
    return value;
  });
}

function write(storage: Storage, key: string, value: unknown) {
  if (value === null) storage.removeItem(key);
  else storage.setItem(key, JSON.stringify(value));
  emit();
}

// ---- cart ----
export type Cart = Record<string, number>; // productId -> quantity
const CART = 'fena.cart';
export const useCart = () => useStored<Cart>(localStorage, CART, {});
export function setCartQuantity(productId: string, quantity: number) {
  const cart = { ...read<Cart>(localStorage, CART, {}) };
  if (quantity <= 0) delete cart[productId];
  else cart[productId] = Math.min(quantity, 100);
  write(localStorage, CART, cart);
}
export const clearCart = () => write(localStorage, CART, null);

// ---- my orders ----
const ORDERS = 'fena.orders';
export const useSavedOrders = () => useStored<SavedOrder[]>(localStorage, ORDERS, []);
export function saveOrder(order: SavedOrder) {
  const orders = read<SavedOrder[]>(localStorage, ORDERS, []).filter((o) => o.id !== order.id);
  write(localStorage, ORDERS, [order, ...orders].slice(0, 50));
}
export const tokenFor = (orderId: string) =>
  read<SavedOrder[]>(localStorage, ORDERS, []).find((o) => o.id === orderId)?.token;

// ---- checkout email ----
const EMAIL = 'fena.email';
export const useCheckoutEmail = () => useStored<string>(localStorage, EMAIL, '');
export const setCheckoutEmail = (email: string) => write(localStorage, EMAIL, email);

// ---- admin key ----
const ADMIN = 'fena.adminKey';
export const useAdminKey = () => useStored<string | null>(sessionStorage, ADMIN, null);
export const setAdminKey = (key: string | null) => write(sessionStorage, ADMIN, key);
export const getAdminKey = () => read<string | null>(sessionStorage, ADMIN, null);
