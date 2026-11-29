"use strict";

let counter = 0;

function clampLow(n) {
  return n < 0 ? 0 : n;
}

function add(a, b) {
  return a + b;
}

const double = (n) => n * 2;

function doubledList(items) {
  return items.map((item) => item * 2);
}

function saveThing(key, value) {
  localStorage.setItem(key, value);
}

function nextCount() {
  counter += 1;
  return counter;
}

module.exports = { add, double, doubledList, saveThing, nextCount };
