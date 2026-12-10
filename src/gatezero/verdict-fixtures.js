// Gate zero verdict test fixtures.
//
// Sacrificial code for the gate zero proof test: two synchronous
// pure functions in the exact shape the engine was built and
// benchmarked for, so a pull request that adds only this file
// produces the BlindMerge app's first real verdict. This file is
// not product code. The pull request that adds it is never
// merged, and the file never reaches main.

// The demo's basket total, unguarded. Three of its hidden
// assumptions break on hostile inputs: a null basket throws, a
// negative quantity returns a negative total, and a discount
// over 100 percent returns a negative total.
function calculateTotal(items, discountPercent) {
  let subtotal = 0;
  for (const item of items) {
    subtotal += item.price * item.quantity;
  }
  const discount = subtotal * (discountPercent / 100);
  const total = subtotal - discount;
  return Number(total.toFixed(2));
}

// The same total with the three guards applied: a non-array
// basket becomes an empty basket, lines with a negative price
// or a non-positive quantity are dropped, and the discount is
// clamped to 0 to 100. Every assumption is expected to hold.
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
