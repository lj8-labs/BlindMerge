// Gate zero verdict test: guarded fixture only.
//
// Sacrificial code for the follow-up half of the gate zero
// proof test: the guarded basket total on its own, so a pull
// request that adds only this file produces a check where
// every assumption holds and the conclusion is success. This
// file is not product code. The pull request that adds it is
// never merged, and the file never reaches main.

// The demo's basket total with the three guards applied: a
// non-array basket becomes an empty basket, lines with a
// negative price or a non-positive quantity are dropped, and
// the discount is clamped to 0 to 100.
function calculateTotalGuarded(items, discountPercent) {
  items = (Array.isArray(items) ? items : []);
  items = items.filter(i => i && i.price >= 0 && i.quantity > 0);
  discountPercent = Math.min(100, Math.max(0, Number(discountPercent) || 0));
  let subtotal = 0;
  for (const item of items) {
    subtotal += item.price * item.quantity;
  }
  const discount = subtotal * (discountPercent / 100);
  const total = subtotal - discount;
  return Number(total.toFixed(2));
}
