/**
 * Seeds the "existing" customers and products owned by other modules.
 * Input is validated against the documented data structures. Upserts, so it is re-runnable
 * (re-running resets stock levels and counters to the seed values: handy for demos).
 */
import { readFile } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from './client.ts';
import { customers, discountCoupons, products } from './schema.ts';

const category = z.enum(['furniture', 'electronics']).nullable();

const customerSeedSchema = z.array(
  z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    email: z.email(),
    deliveryCountry: z.enum(['GB', 'IE']),
    orderCurrency: z.enum(['GBP', 'EUR']),
    completedOrdersCount: z.number().int().min(0),
    abandonedOrdersCount: z.number().int().min(0),
    discountCoupons: z.array(
      z.object({
        code: z.string().min(1).max(64),
        expired: z.boolean(),
        discountPercentage: z.number().gt(0).max(100),
        category,
      }),
    ),
  }),
);

const productSeedSchema = z.array(
  z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    shortDescription: z.string(),
    inStock: z.number().int(),
    allowSellingWhenOutOfStock: z.boolean(),
    category,
    priceList: z.object({
      gbpMinor: z.number().int().min(0).optional(),
      eurMinor: z.number().int().min(0).optional(),
    }),
  }),
);

const SEED_DIR = new URL('../../seed-data/', import.meta.url);

async function readJson(name: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL(name, SEED_DIR), 'utf8'));
}

export async function seed(db: Db): Promise<{ customers: number; products: number }> {
  const customerData = customerSeedSchema.parse(await readJson('customers.json'));
  const productData = productSeedSchema.parse(await readJson('products.json'));

  await db.transaction(async (tx) => {
    for (const c of customerData) {
      await tx
        .insert(customers)
        .values({
          id: c.id,
          name: c.name,
          email: c.email.toLowerCase(),
          deliveryCountry: c.deliveryCountry,
          orderCurrency: c.orderCurrency,
          completedOrdersCount: c.completedOrdersCount,
          abandonedOrdersCount: c.abandonedOrdersCount,
        })
        .onConflictDoUpdate({
          target: customers.id,
          set: {
            name: sql`excluded.name`,
            email: sql`excluded.email`,
            deliveryCountry: sql`excluded.delivery_country`,
            orderCurrency: sql`excluded.order_currency`,
            completedOrdersCount: sql`excluded.completed_orders_count`,
            abandonedOrdersCount: sql`excluded.abandoned_orders_count`,
          },
        });
      for (const coupon of c.discountCoupons) {
        await tx
          .insert(discountCoupons)
          .values({
            customerId: c.id,
            code: coupon.code.toUpperCase(),
            expired: coupon.expired,
            discountBps: Math.round(coupon.discountPercentage * 100),
            category: coupon.category,
          })
          .onConflictDoUpdate({
            target: [discountCoupons.customerId, discountCoupons.code],
            set: {
              expired: sql`excluded.expired`,
              discountBps: sql`excluded.discount_bps`,
              category: sql`excluded.category`,
            },
          });
      }
    }
    for (const p of productData) {
      await tx
        .insert(products)
        .values({
          id: p.id,
          name: p.name,
          shortDescription: p.shortDescription,
          inStock: p.inStock,
          allowSellingWhenOutOfStock: p.allowSellingWhenOutOfStock,
          category: p.category,
          priceGbpMinor: p.priceList.gbpMinor ?? null,
          priceEurMinor: p.priceList.eurMinor ?? null,
        })
        .onConflictDoUpdate({
          target: products.id,
          set: {
            name: sql`excluded.name`,
            shortDescription: sql`excluded.short_description`,
            inStock: sql`excluded.in_stock`,
            allowSellingWhenOutOfStock: sql`excluded.allow_selling_when_out_of_stock`,
            category: sql`excluded.category`,
            priceGbpMinor: sql`excluded.price_gbp_minor`,
            priceEurMinor: sql`excluded.price_eur_minor`,
          },
        });
    }
  });
  return { customers: customerData.length, products: productData.length };
}
