/* BlindMerge landing backdrop: an eye drawn from text characters, fixed
   behind the page content for the whole page. It follows the visitor's
   pointer, blinks every few seconds, drifts with small saccades when the
   pointer is idle, and eases to half strength once the visitor has
   scrolled past the reveal band that follows the hero. That band is a
   deliberate open stretch of page with nothing over the backdrop, so
   the whole eye shows there at full strength; the renderer's display
   height is capped at 92% of the viewport height so the whole eye fits
   the screen at any window size. On desktop the display width is set
   by the room below the hero band as well: it grows to fill that room
   where the room allows more than the width share gives, and it is
   capped by the room, so the whole eye fits the
   first screen at the top of the page too, not only in the band.
   On narrow screens the canvas is normally wider than the viewport
   (the sides crop, which keeps the eye big behind the text); while
   the reveal band is centred the
   canvas eases down to fit the viewport width, so the band shows the
   whole eye there too. While that band is centred on a small screen
   the eye also strengthens: the iris switches to a brighter, heavier
   character ramp and the quiet-zone feather around the eye line
   tightens, so the fitted eye reads boldly on a phone instead of as
   a faint outline. Desktop rendering is unchanged.

   At the very top of the page the eye sits lower than centre. Centred,
   its iris would park behind the hero band and the band's bottom edge
   would cut the eye in half; instead a scroll-driven vertical shift
   holds the whole eye below the band's bottom edge while the hero is
   in view. The shift is tied to the reveal band's position: it falls
   in direct proportion to the scroll as the band approaches the
   centre of the viewport, reaches nothing exactly when the band is
   centred, and stays at nothing for the rest of the scroll. Because
   the shift falls more slowly than the page scrolls, the eye only
   ever travels down the page, never up, and it is never cut in half.
   The value is applied in full on the frame it is measured, with no
   easing step and no lag behind the scroll. The shift is a transform
   on the canvas element, so it costs nothing per frame. In reduced
   mode the still frame takes the shift the current scroll position
   calls for.

   Readability is protected two ways, and both are required:
   1. Surfaces cover the layer: opaque ones (wall tiles, cards, the
      stats plate, the footer) completely, and the hero text sits
      inside one tinted band (the .hero rule in blackout.css) that
      spans the full width of the page, edge to edge, with a uniform
      tint, so the eye shows through calmed behind the whole header,
      evenly, instead of competing with the words. No other open text
      block carries a plate.
   2. Open text blocks carry a data-quiet attribute. The renderer
      measures their live viewport rectangles and fades glyphs toward the
      page background within a feathered distance of any rectangle, iris
      included, so the pupil can never park a bright character behind a
      letter. Any future open text block added to this page must either
      sit on an opaque surface or carry data-quiet. One exception: text
      inside the hero band registers no quiet zone. The band's tint is
      the readability protection there, and fading the eye behind the
      hero text would leave calmer, darker patches inside the band,
      breaking the band's one consistent colour; so the eye renders at
      the same strength behind the hero text as everywhere else in the
      band, and the tint is strong enough to carry the text on its own.

   Mobile browser chrome: on phones the browser toolbars show and hide
   as the visitor scrolls, and each toggle changes the live viewport
   height and fires a resize event with the width unchanged. The eye
   must not react to that. On small screens its geometry is worked out
   from the viewport height measured at setup and held for the life of
   that setup (see vh), and a resize that changes only the height does
   not restart it (see the resize listener below). Without this, every
   toolbar toggle rebuilt the eye mid-scroll: fresh random noise in
   every cell, the reveal fit reset, and the shift recomputed against
   the new height, which read on screen as the eye jumping, resizing
   and flickering while scrolling. Wide screens keep the live height
   and the restart on any resize, exactly as before.

   Performance: frames are capped at about 30fps, the sclera is cached on
   an offscreen canvas and re-rendered only when the blink phase, the
   scroll dim, or the (6px quantised) quiet rectangles have changed, and
   only the iris bounding box is redrawn per frame. Rectangles are
   measured on scroll and resize events, never in the frame loop.
   Rendering pauses while the tab is hidden. Under reduced-motion
   settings the eye is one still frame: fixed gaze, no following, no
   blinking, no loop. */
(function () {
  "use strict";

  var canvas = document.getElementById("eyeBackdrop");
  if (!canvas || !canvas.getContext) return;

  var RAMP = " .·:;+x%#";
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function hexRgb(h) {
    return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  }
  function mixArr(c1, c2, t) {
    return [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)];
  }
  function mix(c1, c2, t) {
    return "rgb(" + Math.round(lerp(c1[0], c2[0], t)) + "," +
      Math.round(lerp(c1[1], c2[1], t)) + "," + Math.round(lerp(c1[2], c2[2], t)) + ")";
  }
  var SCL_LO = hexRgb("#23232B"), SCL_HI = hexRgb("#71717E"), BG = hexRgb("#060607");
  var EDGE = hexRgb("#8E8E99");
  var IRIS_EDGE = hexRgb("#14532D"), IRIS_MID = hexRgb("#35D07F"), IRIS_IN = hexRgb("#7CE8AE");

  function FixedEye(cv) {
    this.cv = cv;
    this.ctx = cv.getContext("2d");
    this.gaze = { x: 0.08, y: 0.02 };
    this.target = { x: 0.08, y: 0.02 };
    this.blink = 0;
    this.blinkStart = -1;
    this.baseBlink = -1;
    this.nextBlink = performance.now() + 1600 + Math.random() * 2400;
    this.lastMove = 0;
    this.nextSaccade = 0;
    this.lastDraw = 0;
    this.running = false;
    this.reduced = false;
    this.dim = 1;
    this.dimTarget = 1;
    this.refH = 0;
    this.bandBottom = 0;
    this.bandCenter = 0;
    this.heroBottom = 0;
    this.shift = 0;
    this.appliedShift = -1;
    this.feather = 90;
    this.baseW = 0;
    this.fitW = 0;
    this.fit = 0;
    this.compact = false;
    this.bandBoost = 0;
    this.appliedW = 0;
    this.baseDim = -1;
    this.rects = [];
    this.rectsDirty = true;
    this.baseRectKey = "";
    this.base = document.createElement("canvas");
    this.bctx = this.base.getContext("2d");
    this.setup();
  }

  FixedEye.prototype.setup = function () {
    var compact = window.innerWidth < 560;
    this.compact = compact;
    /* The height this setup's geometry is worked out from. On small
       screens it is frozen at the value measured here, so mobile
       browser chrome showing and hiding mid-scroll cannot move the
       eye (see vh). A width change restarts the setup and measures
       it again. */
    this.refH = window.innerHeight || 800;
    this.cols = compact ? 60 : 112;
    this.rows = compact ? 20 : 38;
    var fs = compact ? 15 : 16;
    this.ctx.font = "600 " + fs + "px ui-monospace, Menlo, Consolas, monospace";
    this.charW = this.ctx.measureText("M").width;
    this.charH = Math.round(fs * 1.14);
    this.cv.width = Math.round(this.cols * this.charW);
    this.cv.height = Math.round(this.rows * this.charH);
    this.base.width = this.cv.width;
    this.base.height = this.cv.height;
    /* Display size: large and centred. On phones the canvas is wider
       than the viewport so the sides crop and the eye stays big. On
       desktop the width starts as a fixed share of the viewport width
       (the share the reference proportions give it at 1920px wide,
       capped at the same 1240px as before), so the eye keeps the same
       presence on smaller laptop screens. A fixed pixel width left
       it full size only at 1920px, and the room cap below then
       shrank it hard on shorter screens, where the fixed pixel hero
       left it the least room. The desktop block below then grows the
       width past the share where the room under the hero allows it,
       so the eye also fills the first screen on screens that are
       tall for their width. */
    var targetW = compact
      ? Math.round(window.innerWidth * 1.55)
      : Math.min(1240, Math.round(window.innerWidth * 0.534));
    /* Cap the display height at 92% of the viewport height. Uncapped,
       the eye is taller than short viewports and its top and bottom
       crop against the screen edges, so there is no scroll position
       where the whole eye shows. The width gives up whatever the cap
       needs; on tall viewports nothing changes. */
    var maxH = this.vh() * 0.92;
    if (targetW * this.cv.height / this.cv.width > maxH) {
      targetW = Math.round(maxH * this.cv.width / this.cv.height);
    }
    /* The top-of-page fit: at scroll 0 the shift (see shiftMaxPx)
       parks the whole eye below the hero band, so the eye also has
       to fit between the band's bottom edge and the bottom of the
       screen, or its lower half starts under the fold and the first
       screen shows only part of the eye. The glyph's display height
       is 0.46 times the display width (the outline height over the
       y span, the same ratio shiftMaxPx uses), so the room below
       the hero sets a width cap of its own, reserving the shift's
       gap at the bottom of the screen as well as under the band.
       It only ever shrinks the canvas on shorter windows; on tall
       ones the width and height caps above have already decided.
       Phones keep their wider-than-viewport canvas: their
       fit-to-width moment is the reveal band, not the top of the
       page. */
    if (!compact) {
      var heroEl = document.querySelector(".hero");
      if (heroEl) {
        var vhNow = this.vh();
        var heroBot = heroEl.getBoundingClientRect().bottom + window.scrollY;
        var gapNow = Math.max(10, Math.round(vhNow * 0.02));
        /* Fill the room below the hero. The width share above holds
           the eye's proportions on wide screens, but laptop screens
           are taller for their width, so there the same share leaves
           the eye short: it ends well above the bottom of the first
           screen with empty page below it, and reads much smaller
           than in the reference proportions, where the glyph fills
           the room under the hero and its bottom lands at about
           94.5% of the viewport height. So on desktop the width also
           grows to fill that room. The glyph's ink height is 0.426
           times the display width (measured from the rendered
           glyph), and the shift parks the outline a further 0.017 of
           the width below the hero gap, so each pixel of filled
           width costs 0.443 of room; the bottom reserve is 5.5% of
           the viewport height, which lands the glyph's bottom at the
           reference share. The growth is capped at the 1240px design
           maximum and at 85% of the viewport width: the share cap
           only guards against the eye swamping a screen that is
           very tall for its width, and it has to leave the fill rule
           room to work on laptop screens, where the shorter hero
           leaves more of the first screen to fill. The room cap
           below still shrinks the eye on short screens, so the whole
           eye always fits the first screen. */
        var widthForFill = Math.floor((vhNow - heroBot - gapNow - Math.round(vhNow * 0.055)) / 0.443);
        if (widthForFill > targetW) targetW = widthForFill;
        if (targetW > 1240) targetW = 1240;
        var maxShareW = Math.floor(window.innerWidth * 0.85);
        if (targetW > maxShareW) targetW = maxShareW;
        var widthForRoom = Math.floor((vhNow - heroBot - gapNow * 2) / 0.46);
        if (widthForRoom > 0 && widthForRoom < targetW) targetW = widthForRoom;
      }
    }
    /* The fill above can grow the width after the height cap has run,
       so the cap runs once more: the display height never passes 92%
       of the viewport height. */
    if (targetW * this.cv.height / this.cv.width > maxH) {
      targetW = Math.round(maxH * this.cv.width / this.cv.height);
    }
    /* baseW is the everyday display width. fitW is the width the canvas
       eases to while the reveal band is centred, so the whole eye fits
       the screen there: on narrow screens the everyday width is wider
       than the viewport and the eye's sides crop. On wide screens the
       two are the same and nothing ever resizes. */
    this.baseW = targetW;
    this.fitW = compact ? Math.min(targetW, Math.round(window.innerWidth * 0.96)) : targetW;
    this.fit = 0;
    this.appliedW = targetW;
    this.cv.style.width = targetW + "px";
    this.cv.style.height = "auto";
    this.yRange = (this.rows * this.charH) / (this.cols * this.charW);
    this.cells = [];
    for (var r = 0; r < this.rows; r++) {
      for (var c = 0; c < this.cols; c++) {
        this.cells.push({
          c: c, r: r,
          x: (c / (this.cols - 1)) * 2 - 1,
          y: ((r / (this.rows - 1)) * 2 - 1) * this.yRange,
          noise: Math.random()
        });
      }
    }
    this.baseBlink = -1;
    this.baseDim = -1;
    this.bandBoost = 0;
    this.shift = 0;
    this.appliedShift = -1;
    this.cv.style.transform = "";
    this.baseRectKey = "";
    this.rectsDirty = true;
  };

  /* The viewport height the eye's geometry is worked out from. On
     small screens this is the height frozen at setup (see refH), so
     mobile browser chrome showing and hiding cannot change the eye's
     size, shift, fit window or dim point mid-scroll. On wide screens
     it is the live height, exactly as before. */
  FixedEye.prototype.vh = function () {
    return this.compact && this.refH ? this.refH : (window.innerHeight || 800);
  };

  FixedEye.prototype.refreshRects = function () {
    var geom = this.cv.getBoundingClientRect();
    this.geom = geom;
    /* The quiet-zone feather scales with the canvas display height:
       90px on desktop, where the eye is nearly 800px tall, but a fixed
       90px feather around the reveal band's line would blanket the
       whole eye on a phone, where the fitted eye is only about 240px
       tall. 11% of the height, floored at 26px so text always keeps a
       real quiet zone, capped at the desktop 90px. */
    this.feather = Math.max(26, Math.min(90, Math.round(geom.height * 0.11)));
    /* The reveal band's position, in document coordinates: the dim
       does not start until the band has passed the centre of the
       viewport (see dimStart), and the canvas fit is driven by the
       band's centre (see fitTargetNow). Measured here, with the quiet
       rects, so it is never read in the frame loop. */
    var band = document.querySelector(".eye-reveal");
    if (band) {
      var br = band.getBoundingClientRect();
      this.bandBottom = br.bottom + window.scrollY;
      this.bandCenter = (br.top + br.bottom) / 2 + window.scrollY;
    } else {
      this.bandBottom = 0;
      this.bandCenter = 0;
    }
    /* The hero band's bottom edge, also in document coordinates: the
       top-of-page shift (see shiftMaxPx) is measured against it. */
    var hero = document.querySelector(".hero");
    if (hero) {
      this.heroBottom = hero.getBoundingClientRect().bottom + window.scrollY;
    } else {
      this.heroBottom = 0;
    }
    var els = document.querySelectorAll("[data-quiet]");
    var out = [];
    for (var i = 0; i < els.length; i++) {
      /* Hero text registers no quiet zone: the hero band's tint is the
         readability protection there (see the header note), and a faded
         patch behind the hero text would break the band's consistent
         colour. Quiet zones everywhere else on the page are unchanged. */
      if (els[i].closest(".hero")) continue;
      var b = els[i].getBoundingClientRect();
      if (b.bottom < -80 || b.top > this.vh() + 80) continue;
      out.push({
        x0: b.left - geom.left, y0: b.top - geom.top,
        x1: b.right - geom.left, y1: b.bottom - geom.top
      });
    }
    this.rects = out;
    this.rectsDirty = false;
  };

  /* Scroll position where the dim to half strength begins. The plain
     rule is 0.75 viewport heights, but the reveal band after the hero
     is the eye's showcase: the dim never starts before the band's
     bottom edge has passed the centre of the viewport, so the eye is
     at full strength for the whole time the band is centred. */
  FixedEye.prototype.dimStart = function () {
    var vh = this.vh();
    var start = vh * 0.75;
    if (this.bandBottom) start = Math.max(start, this.bandBottom - vh * 0.5);
    return start;
  };

  /* Whether the canvas should currently be at its fitted width: yes
     while the reveal band's centre is within 0.6 viewport heights of
     the viewport's centre, so the fit has eased in by the time the
     band is centred and eases back out as it leaves. */
  FixedEye.prototype.fitTargetNow = function () {
    if (!this.bandCenter || this.fitW >= this.baseW) return 0;
    var vh = this.vh();
    var d = Math.abs(this.bandCenter - (window.scrollY + vh / 2));
    return d < vh * 0.6 ? 1 : 0;
  };

  /* Whether the mobile reveal strengthening should currently apply:
     only on small screens, and only while the reveal band is centred
     (the same condition that fits the canvas to the viewport width).
     On desktop this is always 0, so desktop rendering never changes. */
  FixedEye.prototype.boostTargetNow = function () {
    if (!this.compact) return 0;
    return this.fitTargetNow();
  };

  /* The quiet-zone feather in force right now. While the mobile
     reveal boost is active the feather tightens to 55% of its normal
     width (floored at 14px, so the eye line always keeps a real quiet
     zone), which stops the eye line's feather from washing out the
     fitted eye on a phone. */
  FixedEye.prototype.effectiveFeather = function () {
    var f = this.feather || 90;
    if (this.bandBoost > 0) f = Math.max(14, Math.round(f * (1 - 0.45 * this.bandBoost)));
    return f;
  };

  /* Apply the display width for the current fit value. The grid is not
     rebuilt: the canvas element simply scales, and the quiet rects are
     re-measured because the canvas geometry changed. */
  FixedEye.prototype.applyWidth = function () {
    var w = Math.round(lerp(this.baseW, this.fitW, this.fit));
    if (w !== this.appliedW) {
      this.appliedW = w;
      this.cv.style.width = w + "px";
      this.rectsDirty = true;
    }
  };

  /* The full top-of-page shift, in display pixels: how far the canvas
     centre must move down from the viewport centre so the whole eye
     sits below the hero band's bottom edge at scroll 0. The eye's
     half-height in display pixels is its normalised half-height
     (0.46, the outline height H in renderBase at rest) over the y
     span (2 * yRange) times the canvas display height; a small gap
     is added so the eye never quite touches the band's border. Zero
     when the measured geometry cannot support the shift. */
  FixedEye.prototype.shiftMaxPx = function () {
    if (!this.heroBottom || !this.geom || !this.geom.height || !this.yRange) return 0;
    var vh = this.vh();
    var eyeHalf = 0.46 / (2 * this.yRange) * this.geom.height;
    var gap = Math.max(10, Math.round(vh * 0.02));
    return Math.max(0, Math.round(this.heroBottom + eyeHalf + gap - vh / 2));
  };

  /* How much of the shift applies at the current scroll position: all
     of it at scroll 0, falling in direct proportion to the scroll as
     the reveal band approaches the centre of the viewport, none from
     the moment the band is centred onwards. Driven by the band's
     measured centre, the same measurement the fit and the dim already
     use. The fall is linear, so the eye's position down the page only
     ever increases: it never jumps or drifts back up. */
  FixedEye.prototype.shiftTargetNow = function () {
    if (!this.bandCenter || !this.heroBottom) return 0;
    var vh = this.vh();
    var centreAt = this.bandCenter - vh / 2;
    if (centreAt <= 0) return 0;
    return clamp(1 - window.scrollY / centreAt, 0, 1);
  };

  /* Apply the current shift as a transform on the canvas element: the
     stylesheet centres the canvas with translate(-50%, -50%), so the
     shift rides inside that same transform and the compositor moves
     the layer for free. At zero the inline transform is cleared and
     the stylesheet value stands alone again. The quiet rects are
     re-measured because the canvas geometry changed. */
  FixedEye.prototype.applyShift = function () {
    var px = Math.round(this.shiftMaxPx() * this.shift);
    if (px !== this.appliedShift) {
      this.appliedShift = px;
      this.cv.style.transform = px
        ? "translate(-50%, calc(-50% + " + px + "px))"
        : "";
      this.rectsDirty = true;
    }
  };

  /* Attenuation for a point in canvas display pixels. 1 is full
     strength; inside a quiet rectangle glyphs fade to a 0.08 floor,
     feathered over this.feather px. The scroll dim multiplies the
     result. */
  FixedEye.prototype.attPx = function (px, py) {
    var dMin = 1e9;
    for (var i = 0; i < this.rects.length; i++) {
      var q = this.rects[i];
      var dx = Math.max(q.x0 - px, 0, px - q.x1);
      var dy = Math.max(q.y0 - py, 0, py - q.y1);
      var d = Math.sqrt(dx * dx + dy * dy);
      if (d < dMin) dMin = d;
    }
    var t = clamp(dMin / this.effectiveFeather(), 0, 1);
    t = t * t * (3 - 2 * t);
    var a = 0.08 + 0.92 * t;
    return a * this.dim;
  };

  FixedEye.prototype.cellPx = function (cell) {
    var g = this.geom;
    if (!g || !g.width) return { px: 0, py: 0 };
    return {
      px: (cell.c + 0.5) / this.cols * g.width,
      py: (cell.r + 0.5) / this.rows * g.height
    };
  };

  FixedEye.prototype.renderBase = function (blink) {
    var ctx = this.bctx;
    ctx.clearRect(0, 0, this.base.width, this.base.height);
    ctx.font = this.ctx.font;
    ctx.textBaseline = "top";
    var H = 0.46 * (1 - blink * 0.93);
    for (var i = 0; i < this.cells.length; i++) {
      var cell = this.cells[i], x = cell.x, y = cell.y;
      var hx = H * Math.pow(Math.max(0, 1 - Math.pow(Math.abs(x), 2.7)), 0.6);
      if (Math.abs(y) > hx) continue;
      var edge = hx - Math.abs(y);
      var p = this.cellPx(cell);
      var a = this.attPx(p.px, p.py);
      var ch, col;
      if (edge < 0.045) {
        ch = "#";
        col = mix(EDGE, BG, 1 - a);
      } else {
        if (cell.noise > 0.06 + 0.94 * a) continue;
        var d = clamp(0.44 + 0.38 * cell.noise + 0.20 * (1 - Math.abs(y) / Math.max(hx, 0.001)), 0, 1);
        ch = RAMP[Math.min(RAMP.length - 1, Math.floor(d * RAMP.length))];
        col = mix(mix(SCL_LO, SCL_HI, d), BG, 1 - a);
      }
      ctx.fillStyle = col;
      ctx.fillText(ch, cell.c * this.charW, cell.r * this.charH);
    }
    this.baseBlink = blink;
    this.baseDim = this.dim;
    this.baseRectKey = this.rectKey();
  };

  /* Rect positions quantised to 6px steps: small scroll deltas reuse the
     cached base, and the feather hides the lag. The feather itself is
     part of the key: it changes when the canvas is fitted or resized,
     and the cached base must not outlive it. */
  FixedEye.prototype.rectKey = function () {
    var s = "f" + this.effectiveFeather() + "b" + Math.round(this.bandBoost * 20) + ";";
    for (var i = 0; i < this.rects.length; i++) {
      var q = this.rects[i];
      s += Math.round(q.x0 / 6) + "," + Math.round(q.y0 / 6) + "," +
        Math.round(q.x1 / 6) + "," + Math.round(q.y1 / 6) + ";";
    }
    return s;
  };

  FixedEye.prototype.drawIris = function () {
    var ctx = this.ctx, gx = this.gaze.x, gy = this.gaze.y;
    var squash = Math.max(1 - this.blink * 0.93, 0.07);
    var H = 0.46 * squash;
    ctx.font = this.ctx.font;
    ctx.textBaseline = "top";
    /* Only cells inside the iris bounding box are touched this frame:
       roughly a quarter of the grid, which keeps a normal frame cheap. */
    var colF = (gx + 1) / 2 * (this.cols - 1), rowF = (gy / this.yRange + 1) / 2 * (this.rows - 1);
    var rx = 0.46 / 2 * (this.cols - 1), ry = 0.46 / this.yRange / 2 * (this.rows - 1);
    var c0 = Math.max(0, Math.floor(colF - rx)), c1 = Math.min(this.cols - 1, Math.ceil(colF + rx));
    var r0 = Math.max(0, Math.floor(rowF - ry)), r1 = Math.min(this.rows - 1, Math.ceil(rowF + ry));
    for (var r = r0; r <= r1; r++) {
      for (var c = c0; c <= c1; c++) {
        var cell = this.cells[r * this.cols + c], x = cell.x, y = cell.y;
        var ex = x - gx, ey = (y - gy) / squash;
        var d = Math.sqrt(ex * ex + ey * ey);
        if (d > 0.40) continue;
        var hx = H * Math.pow(Math.max(0, 1 - Math.pow(Math.abs(x), 2.7)), 0.6);
        if (Math.abs(y) > hx) continue;
        var p = this.cellPx(cell);
        var a = this.attPx(p.px, p.py);
        if (d < 0.165) {
          ctx.fillStyle = "#060607";
          ctx.fillRect(cell.c * this.charW - 0.5, cell.r * this.charH, this.charW + 1, this.charH);
          continue;
        }
        var spokes = 0.62 + 0.34 * Math.abs(Math.sin(Math.atan2(ey, ex) * 14)) + (0.40 - d) * 0.5;
        var spokeIdx = Math.min(3, Math.floor(clamp(spokes, 0, 1) * 4));
        /* Mobile reveal boost: a brighter, heavier ramp for the iris
           (x % # @ instead of + x % #) and colours lifted toward the
           brightest iris tone, eased by bandBoost. At bandBoost 0 the
           ramp and colours are exactly the original ones. */
        var ch = this.bandBoost > 0.5 ? "x%#@"[spokeIdx] : RAMP[5 + spokeIdx];
        var base = d > 0.355 ? IRIS_EDGE : (d > 0.24 ? IRIS_MID : IRIS_IN);
        if (this.bandBoost > 0) base = mixArr(base, IRIS_IN, this.bandBoost * 0.38);
        /* The iris fades exactly as the sclera does: at the quiet-zone
           floor a glyph keeps only the floor fraction of its colour, so
           the pupil can sit behind a text block without tinting it. */
        ctx.fillStyle = mix(base, BG, 1 - a);
        ctx.fillText(ch, cell.c * this.charW, cell.r * this.charH);
      }
    }
    /* highlight plus the red glint: the break the eye is looking for */
    var g = this.geom;
    var scaleX = g && g.width ? this.cv.width / g.width : 1;
    var hx2 = (gx - 0.05 + 1) / 2 * this.cv.width;
    var hy2 = ((gy - 0.055 * squash) / this.yRange + 1) / 2 * this.cv.height;
    var attC = this.attPx(hx2 / scaleX, hy2 / scaleX);
    /* Highlight and glint fade with the same attenuation, so neither can
       put a bright dot behind a letter either. */
    ctx.fillStyle = "rgba(245,245,244," + (0.95 * attC) + ")";
    ctx.beginPath();
    ctx.arc(hx2, hy2, this.charW * 0.34, 0, 6.2832);
    ctx.fill();
    var grx = (gx + 0.058 + 1) / 2 * this.cv.width;
    var gry = ((gy + 0.062 * squash) / this.yRange + 1) / 2 * this.cv.height;
    ctx.fillStyle = "rgba(255,75,62," + (0.85 * attC) + ")";
    ctx.beginPath();
    ctx.arc(grx, gry, this.charW * 0.17, 0, 6.2832);
    ctx.fill();
  };

  FixedEye.prototype.paint = function () {
    if (this.rectsDirty) this.refreshRects();
    var key = this.rectKey();
    if (Math.abs(this.blink - this.baseBlink) > 0.03 || this.baseBlink < 0 ||
        Math.abs(this.dim - this.baseDim) > 0.04 || key !== this.baseRectKey) {
      this.renderBase(this.blink);
    }
    this.ctx.clearRect(0, 0, this.cv.width, this.cv.height);
    this.ctx.drawImage(this.base, 0, 0);
    this.drawIris();
  };

  FixedEye.prototype.frame = function (now) {
    if (!this.running) return;
    var self = this;
    this.raf = requestAnimationFrame(function (t) { self.frame(t); });
    if (now - this.lastDraw < 30) return; /* cap at about 30fps */
    this.lastDraw = now;
    if (this.blinkStart < 0 && now > this.nextBlink) this.blinkStart = now;
    if (this.blinkStart >= 0) {
      var t = (now - this.blinkStart) / 260;
      if (t >= 1) {
        this.blink = 0;
        this.blinkStart = -1;
        this.nextBlink = now + 2200 + Math.random() * 3200;
      } else {
        this.blink = Math.sin(t * Math.PI);
      }
    }
    /* No pointer lately: drift to a new resting point now and then. This
       is also the idle behaviour touch devices get, since they have no
       cursor to follow. */
    if (now - this.lastMove > 3000 && now > this.nextSaccade) {
      this.target = { x: Math.random() * 0.66 - 0.33, y: Math.random() * 0.28 - 0.14 };
      this.nextSaccade = now + 1100 + Math.random() * 1700;
    }
    this.gaze.x += (this.target.x - this.gaze.x) * 0.13;
    this.gaze.y += (this.target.y - this.gaze.y) * 0.13;
    /* Reveal fit: on narrow screens the canvas eases to its fitted
       width as the reveal band approaches the centre of the viewport,
       and back out as it leaves, at the same ease as the dim. */
    if (this.fitW < this.baseW) {
      this.fit += (this.fitTargetNow() - this.fit) * 0.06;
      this.applyWidth();
    }
    /* Mobile reveal boost eases with the fit: the iris ramp, iris
       brightness and the tighter feather all follow bandBoost, and
       the rect key carries it so the cached base re-renders as it
       changes. */
    this.bandBoost += (this.boostTargetNow() - this.bandBoost) * 0.06;
    /* Top-of-page shift: the band-tied target is applied in full on
       this frame, with no easing step, so the shift is always exactly
       where the current scroll position puts it and never trails
       behind the scroll. */
    this.shift = this.shiftTargetNow();
    this.applyShift();
    /* Scroll dim: full strength through the hero and the reveal band,
       half strength after the band, eased at about 6% of the remaining
       distance per frame. Rects are refreshed first when dirty so the
       band position behind dimStart and the fit is current. */
    if (this.rectsDirty) this.refreshRects();
    this.dimTarget = window.scrollY > this.dimStart() ? 0.5 : 1;
    this.dim += (this.dimTarget - this.dim) * 0.06;
    this.paint();
  };

  FixedEye.prototype.start = function (reduced) {
    this.stop();
    this.reduced = reduced;
    /* Measure before the first frame either way: the shift carries
       no easing, so the first painted frame must already carry the
       value the current scroll position calls for, with no frame of
       the centred eye flashing at the top of the page. */
    this.refreshRects();
    if (reduced) {
      /* One still frame: fixed gaze, no following, no blinking. */
      this.gaze = { x: 0.30, y: 0.02 };
      this.blink = 0;
      this.baseBlink = -1;
      this.refreshRects();
      /* No loop to ease the fit in reduced mode: snap to the width the
         current scroll position calls for. */
      this.fit = this.fitTargetNow();
      this.applyWidth();
      this.bandBoost = this.boostTargetNow();
      /* The still frame takes the shift the current scroll position
         calls for, so it sits where the animated eye sits. */
      this.shift = this.shiftTargetNow();
      this.applyShift();
      this.dim = window.scrollY > this.dimStart() ? 0.5 : 1;
      this.paint();
      return;
    }
    this.running = true;
    var self = this;
    this.raf = requestAnimationFrame(function (t) { self.frame(t); });
  };

  FixedEye.prototype.stop = function () {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
  };

  FixedEye.prototype.pointAt = function (clientX, clientY) {
    var rect = this.cv.getBoundingClientRect();
    if (!rect.width) return;
    var dx = (clientX - (rect.left + rect.width / 2)) / (rect.width / 2);
    var dy = (clientY - (rect.top + rect.height / 2)) / (rect.height / 2);
    this.target = { x: clamp(dx, -1, 1) * 0.36, y: clamp(dy, -1, 1) * 0.17 };
    this.lastMove = performance.now();
  };

  var eye = new FixedEye(canvas);
  var mq = window.matchMedia("(prefers-reduced-motion: reduce)");

  function reducedOn() { return mq.matches; }

  function restart() {
    eye.setup();
    eye.start(reducedOn());
  }

  eye.start(reducedOn());

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () {
      eye.rectsDirty = true;
      if (eye.reduced) eye.paint();
    });
  }

  /* Reveal transitions move the registered blocks during the first
     second or so after load. Re-measure as they settle (and on any later
     transition end) so the quiet zones land on the text's final
     position, not its pre-reveal one. Marking dirty is cheap: the base
     only re-renders if the quantised rectangles actually changed. */
  function markDirty() {
    eye.rectsDirty = true;
    if (eye.reduced) eye.paint();
  }
  [200, 700, 1600].forEach(function (ms) { setTimeout(markDirty, ms); });
  document.addEventListener("transitionend", markDirty, true);

  window.addEventListener("pointermove", function (e) {
    if (!eye.reduced) eye.pointAt(e.clientX, e.clientY);
  }, { passive: true });
  window.addEventListener("touchstart", function (e) {
    if (!eye.reduced && e.touches.length) eye.pointAt(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: true });

  /* Quiet rects are re-measured on scroll and resize only, never per
     frame. In reduced mode the still frame is repainted (rAF throttled)
     so its quiet zones stay behind the text the visitor is reading. */
  var scrollTick = false;
  window.addEventListener("scroll", function () {
    eye.rectsDirty = true;
    if (eye.reduced && !scrollTick) {
      scrollTick = true;
      requestAnimationFrame(function () {
        scrollTick = false;
        eye.fit = eye.fitTargetNow();
        eye.applyWidth();
        eye.bandBoost = eye.boostTargetNow();
        eye.shift = eye.shiftTargetNow();
        eye.applyShift();
        eye.dim = window.scrollY > eye.dimStart() ? 0.5 : 1;
        eye.paint();
      });
    }
  }, { passive: true });

  var resizeT;
  var lastW = window.innerWidth;
  window.addEventListener("resize", function () {
    clearTimeout(resizeT);
    resizeT = setTimeout(function () {
      var w = window.innerWidth;
      /* Mobile browser chrome showing and hiding changes only the
         height (see the header note): on small screens there is
         nothing to rebuild, so the quiet rects are re-measured and
         the restart is skipped. A restart here rebuilt the eye
         mid-scroll, which is the jumping and flickering this guards
         against. A width change (rotation, a real window resize)
         restarts as before, and wide screens always restart. */
      if (eye.compact && w === lastW) { markDirty(); return; }
      lastW = w;
      restart();
    }, 180);
  });

  /* Pause while the tab is hidden; a fixed layer cannot scroll off
     screen, so this is the only pause the treatment needs. */
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      eye.stop();
    } else if (!reducedOn()) {
      eye.start(false);
    }
  });

  if (mq.addEventListener) {
    mq.addEventListener("change", function () { eye.start(reducedOn()); });
  }
})();
