import { expect, test } from '@playwright/test';

// Each test gets a fresh browser context, so the cart starts empty. Coupons are single-use and
// covered by integration tests, so this flow stays repeatable against the same database.
test('browse → checkout → failed then successful payment → confirmation email → refund', async ({ page, request }) => {
  await page.goto('/');
  await page.locator('li', { hasText: 'Oak Writing Desk' }).getByRole('button', { name: 'Add to cart' }).click();
  await page.locator('li', { hasText: 'Mechanical Keyboard' }).getByRole('button', { name: 'Add to cart' }).click();
  await page.getByRole('link', { name: /Cart/ }).click();

  await page.getByLabel('Email address').fill('dan@example.co.uk');
  await expect(page.getByText('Total payable')).toBeVisible();
  const totalWithoutCoupon = await page.locator('dd').last().textContent();

  await page.getByRole('button', { name: /Place order/ }).click();
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
  await expect(page.getByText('Complete payment within')).toBeVisible();
  await expect(page.getByText(totalWithoutCoupon!).first()).toBeVisible();

  await page.getByRole('button', { name: 'Simulate failed payment' }).click();
  await expect(page.getByText(/last payment attempt was declined/)).toBeVisible();

  await page.getByRole('button', { name: /simulate success/ }).click();
  await expect(page.getByText('Paid', { exact: true })).toBeVisible();
  await expect(page.getByText('Payment successful')).toBeVisible();

  // The worker sends the confirmation email asynchronously; the page polls until it is sent.
  await expect(page.locator('li', { hasText: 'Order confirmation' }).getByText('sent')).toBeVisible({ timeout: 15_000 });
  const orderRef = (await page.getByRole('heading', { level: 1 }).textContent())!.replace('Order ', '');
  const mail = await request.get('http://localhost:8025/api/v1/search?query=' + encodeURIComponent(`subject:"Order confirmation ${orderRef}"`));
  expect((await mail.json()).messages_count).toBeGreaterThan(0);

  await page.getByRole('button', { name: 'Request full refund' }).click();
  await page.getByRole('button', { name: 'Yes, refund' }).click();
  await expect(page.getByText('Refund completed')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Refunded', { exact: true }).first()).toBeVisible();

  await page.getByRole('link', { name: 'My orders' }).click();
  await expect(page.getByText(`Order ${orderRef}`)).toBeVisible();
});

test('unknown customer cannot place an order', async ({ page }) => {
  await page.goto('/');
  await page.locator('li', { hasText: 'Oak Writing Desk' }).getByRole('button', { name: 'Add to cart' }).click();
  await page.goto('/checkout');
  await page.getByLabel('Email address').fill('stranger@example.com');
  await expect(page.getByRole('alert')).toContainText('could not find a customer account');
  await expect(page.getByRole('button', { name: /Place order/ })).toBeDisabled();
});
