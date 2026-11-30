function firstItemSafe(list) { if (!Array.isArray(list) || list.length === 0) return null; return list[0]; }
module.exports = { firstItemSafe };
