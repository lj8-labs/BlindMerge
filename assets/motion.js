(function () {
  if (!("IntersectionObserver" in window)) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  document.documentElement.classList.add("motion");

  var revealSelector = [
    ".band h2",
    ".band .body-copy",
    ".stub-h",
    ".wall-head",
    ".bignum",
    ".wall-note",
    ".step",
    ".why-item",
    ".stat-card",
    ".faq-item",
    ".pr-card",
    ".free-list li",
    ".scope",
    ".repo-row",
    "details.function",
    ".fn-row",
    ".confirm",
    ".held-banner",
    ".scan-summary",
    ".demo-code",
    ".demo-wall h2",
    ".controls",
    ".sum-line",
    ".function-result h3"
  ].join(", ");

  var revealElements = new Set();
  var countedElements = new WeakSet();

  var revealObserver = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      var element = entry.target;
      revealObserver.unobserve(element);
      element.classList.add("is-visible");
      element.addEventListener("animationend", function tidy(event) {
        if (event.target !== element) return;
        element.classList.remove("reveal", "is-visible");
        element.style.animationDelay = "";
        delete element.dataset.motionReveal;
        element.removeEventListener("animationend", tidy);
      });
    });
  }, { threshold: 0.12, rootMargin: "0px 0px -6% 0px" });

  function siblingDelay(element) {
    if (!element.parentElement) return 0;
    var count = 0;
    var sibling = element.parentElement.firstElementChild;
    while (sibling && sibling !== element) {
      if (sibling.dataset && sibling.dataset.motionReveal) count += 1;
      sibling = sibling.nextElementSibling;
    }
    return Math.min(count * 70, 210);
  }

  function markReveal(element) {
    if (!element || element.nodeType !== 1 || revealElements.has(element)) return;
    revealElements.add(element);
    element.dataset.motionReveal = "true";
    element.style.animationDelay = siblingDelay(element) + "ms";
    element.classList.add("reveal");
    revealObserver.observe(element);
  }

  function collect(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.matches(revealSelector)) markReveal(root);
    root.querySelectorAll(revealSelector).forEach(markReveal);
  }

  function firstNumberTextNode(element) {
    var walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    var node = walker.nextNode();
    while (node) {
      if (/\d/.test(node.nodeValue)) return node;
      node = walker.nextNode();
    }
    return null;
  }

  function animateCount(element) {
    if (countedElements.has(element)) return;
    countedElements.add(element);

    var node = firstNumberTextNode(element);
    if (!node) return;
    var original = node.nodeValue;
    var match = original.match(/-?\d+(?:\.\d+)?/);
    if (!match) return;

    var decimals = match[0].includes(".") ? match[0].split(".")[1].length : 0;
    var target = Number(match[0]);
    var prefix = original.slice(0, match.index);
    var suffix = original.slice(match.index + match[0].length);
    var duration = 1000;
    var startedAt = null;

    function frame(now) {
      if (startedAt === null) startedAt = now;
      var progress = Math.min((now - startedAt) / duration, 1);
      var eased = 1 - Math.pow(1 - progress, 3);
      var value = target * eased;
      var formatted = decimals ? value.toFixed(decimals) : String(Math.round(value));
      node.nodeValue = prefix + formatted + suffix;
      if (progress < 1) {
        window.requestAnimationFrame(frame);
      } else {
        node.nodeValue = original;
      }
    }

    window.requestAnimationFrame(frame);
  }

  var countObserver = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      countObserver.unobserve(entry.target);
      animateCount(entry.target);
    });
  }, { threshold: 0.35 });

  collect(document.body);
  document.querySelectorAll("[data-count-up]").forEach(function (element) {
    countObserver.observe(element);
  });

  if ("MutationObserver" in window) {
    var mutationObserver = new MutationObserver(function (records) {
      records.forEach(function (record) {
        record.addedNodes.forEach(collect);
      });
    });
    mutationObserver.observe(document.body, { childList: true, subtree: true });
  }
})();
