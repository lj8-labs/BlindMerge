// Proof trigger only: retargeted to main after PR #77 merged. No behaviour change.
function calculateTotal(items, discountPercent) {
  let subtotal = 0;
  for (const item of items) {
    subtotal += item.price * item.quantity;
  }
  const discount = subtotal * (discountPercent / 100);
  const total = subtotal - discount;
  return Number(total.toFixed(2));
}

function calculateTotalGuarded(items, discountPercent) {
  if (!Array.isArray(items)) items = [];
  const lines = items.filter((item) => item.price >= 0 && item.quantity > 0);
  const rate = Math.min(100, Math.max(0, discountPercent));
  let subtotal = 0;
  for (const item of lines) {
    subtotal += item.price * item.quantity;
  }
  const discount = subtotal * (rate / 100);
  return Number((subtotal - discount).toFixed(2));
}
