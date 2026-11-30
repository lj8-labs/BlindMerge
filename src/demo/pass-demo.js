function firstItemSafe(list) { if (!Array.isArray(list) || list.length === 0) return null; return list[0]; }
function lastItemSafe(list) { if (!Array.isArray(list) || list.length === 0) return null; return list[list.length - 1]; }
module.exports = { firstItemSafe, lastItemSafe };
