// The map (partials/map.html), made to answer, in two layers (#214).
//
// Delivery:
// - A tap on a town puts its ZIP in the ZIP field on the map, which
//   answers to screen readers and announces an nff:zip event.
// - On nff:zip, from any check on the page, the map outlines that ZIP
//   and drops its one pin onto its middle, with a tag: the town, an
//   egg and a hen (struck through where we don't deliver them) and the
//   delivery price, or "No delivery" and a way to the Places layer.
// - With a mouse, the pointer over a town shows the same tag.
// - A second tap on that town, or a tap on water, clears the check,
//   the pin and the outline (M1). A town we don't deliver to, in
//   Connecticut or beyond, picks like any other, outlined in grey.
//
// Places:
// - A pin, or its row in the list beside the map, opens the place's
//   card in its row, one at a time. Each pin carries the number of its
//   row. The farm and the Foster market stand apart at the whole map.
//   A place, or a series on its card, past its season goes, and the
//   rest are numbered again.
// - The list is one: the farm, then each location by the next date the
//   farm attends there. The build carries the locations, their days
//   and hours and their seasons; /api/events orders the list. The
//   cards show no individual dates and link nowhere to the order page (#326).
// - The selected pin is lighter, with a glow, and its town is outlined
//   in the brand green, as Delivery outlines the ZIP picked.
// - The top bar's link to a pop-up, #place-…, opens its card.
//
// Places opens framed on its pins, and refits when they change;
// Delivery shows the whole state. The list beside the map scrolls when
// it runs longer than the map.
//
// Both: it zooms with its buttons, a pinch (a trackpad's too), a
// double click (not a double tap) or ctrl and the wheel, and pans with
// a drag once zoomed. At full size a swipe still scrolls the page.
//
// Wording is a draft for James (#138, #214).
//
// Length limits: exception on #791 (Rule exceptions log) until #1131.

import { Camera } from "./camera.js";
import { drawTag, drawTip, standOn } from "./draw.js";
import { clearance, fit } from "./fit.mjs";
import { partsOf } from "./parts.js";
import { schedule, watchSeasons } from "./schedule.js";
import { expire, number } from "./seasons.js";
import { hashTarget } from "./seasons.mjs";
import { MARGIN, inFrame } from "./stand.mjs";
import { tagFacts, toneOf, zipOf } from "./tag.mjs";
import { FIT_MAX_ZOOM, FIT_PAD_PX, PIN_PX, pannedBy } from "./view.mjs";
import { up as fromWidth } from "../utils/breakpoints.mjs";

// A pointer that moves further than this is dragging, not tapping.
const SLOP = 6;

// A shape's ZIP and tone (tag.mjs), read from the markup.
const zipAt = (area) => zipOf(area.dataset.zip);
const toneAt = (area) => toneOf([...area.classList]);

const wire = (map) => {
  // What has ended goes, and the rest are numbered (seasons.js).
  expire(map);
  number(map);

  // The elements, found once (parts.js).
  const parts = partsOf(map);
  const { frame, svg, drop, dropAt, tag, tabs, list, picks, towns, form } =
    parts;
  let pins = [...map.querySelectorAll("[data-map-pin]")];
  const pinOf = (n) => map.querySelector(`[data-map-pin="${n}"]`);
  let open = null;
  // The ZIP the dropped pin stands on.
  let picked = null;

  // The tag beside the pointer: the dropped pin's tag, copied, without
  // its link, which the pointer could never reach.
  const tip = tag.cloneNode(true);

  tip.removeAttribute("data-map-drop-tag");
  for (const el of tip.querySelectorAll("*")) {
    for (const name of Object.keys(el.dataset)) delete el.dataset[name];
  }
  tip.querySelector(".map-tag-link").remove();
  tip.classList.add("is-tip");
  tip.setAttribute("aria-hidden", "true");
  frame.append(tip);

  // The pointers down on the map, for drags and pinches.
  const pointers = new Map();
  let dragging = false;
  let startView = null;
  let startPoint = null;
  let startSpread = 0;

  const layer = () => map.dataset.layer;

  // The camera: the view, its moves and its draw (camera.js). It reads
  // the pins held now, and after each draw the tag stands again.
  const camera = new Camera(parts, {
    pins: () => pins,
    layer,
    drawn: () => placeTag(),
  });

  // The dropped pin's tag over its pin and clear of the zoom
  // (stand.mjs, draw.js), hidden while its pin is out of the frame.
  const placeTag = () => {
    if (tag.hidden || !dropAt.dataset.x) return;

    const at = camera.onScreen(Number(dropAt.dataset.x),
      Number(dropAt.dataset.y));

    tag.style.visibility = inFrame(at) ? "" : "hidden";
    standOn(tag, at, { lift: PIN_PX, frame,
      zoom: map.querySelector(".map-zoom") });
  };

  // The list beside the map ends where the map does, and scrolls. On a
  // phone it sits below the map and the page scrolls instead.
  const side = matchMedia(fromWidth("lg"));
  const fitList = () => {
    if (!list) return;
    if (list.hidden || !side.matches) {
      list.style.removeProperty("max-height");
      return;
    }
    list.style.maxHeight = `${Math.max(0, frame.getBoundingClientRect().bottom
      - list.getBoundingClientRect().top)}px`;
  };

  if (list && "ResizeObserver" in window) {
    new ResizeObserver(fitList).observe(frame);
  }
  addEventListener("resize", fitList);

  // Layers.

  // Pins are Tab stops only where they show: Safari still stops on
  // the ones Delivery hides with display: none.
  const stops = () => {
    for (const pin of pins) pin.tabIndex = layer() === "places" ? 0 : -1;
  };

  stops();

  function setLayer(name) {
    if (!tabs.length || layer() === name) return;
    map.dataset.layer = name;
    stops();
    for (const t of tabs) {
      const on = t.dataset.mapLayer === name;

      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      if (on) frame.setAttribute("aria-labelledby", t.id);
    }
    for (const el of map.querySelectorAll("[data-map-for]")) {
      el.hidden = el.dataset.mapFor !== name;
    }
    if (name === "delivery") close();
    hideTip();
    camera.go(camera.home());
    fitList();
    camera.apply();
  }

  for (const [i, t] of tabs.entries()) {
    t.addEventListener("click", () => setLayer(t.dataset.mapLayer));
    t.addEventListener("keydown", (e) => {
      const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];

      if (!d) return;
      const next = tabs[(i + d + tabs.length) % tabs.length];

      setLayer(next.dataset.mapLayer);
      next.focus();
    });
  }

  // Cards.

  const rowOf = (n) => (list
    ? list.querySelector(`[data-map-show="${n}"]`) : null);

  const pressed = (n) => {
    for (const pin of pins) {
      pin.setAttribute("aria-pressed", String(pin.dataset.mapPin === n));
    }
    for (const b of map.querySelectorAll("[data-map-show]")) {
      const on = b.dataset.mapShow === n;

      b.setAttribute("aria-expanded", String(on));
      b.closest("li").toggleAttribute("data-open", on);
    }
  };

  // The ZIP shape a pin stands in, found once, by its tip.
  const shapes = [...svg.querySelectorAll(".map-zip")];
  const homes = new Map();
  const homeOf = (pin) => {
    if (!homes.has(pin)) {
      const at = new DOMPoint(Number(pin.dataset.x), Number(pin.dataset.y));

      homes.set(pin, shapes.find((s) => s.isPointInFill(at)) || null);
    }

    return homes.get(pin);
  };

  const outline = (home) => {
    for (const t of towns) {
      if (home) {
        t.setAttribute("d", home.getAttribute("d"));
        t.removeAttribute("hidden");
      } else {
        t.setAttribute("hidden", "");
      }
    }
  };

  function close() {
    if (!open) return;
    open.hidden = true;
    open = null;
    pressed(null);
    outline(null);
    // The selected pin painted last; back in its place.
    for (const pin of pins) pin.parentNode.append(pin);
  }

  // The row, with its card, brought into view: in the list alone where
  // the list scrolls, in the page where it sits below the map.
  const reveal = (row) => {
    const item = row.closest("li");
    const at = item.getBoundingClientRect();

    if (list.scrollHeight > list.clientHeight) {
      const box = list.getBoundingClientRect();

      if (at.top < box.top) list.scrollTop += at.top - box.top;
      else if (at.bottom > box.bottom) list.scrollTop += at.bottom - box.bottom;
    } else if (at.top < 0 || at.bottom > innerHeight) {
      item.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  };

  // A pin out of view, or too near an edge to show, is brought in.
  const bringIn = (pin) => {
    const at = camera.onScreen(Number(pin.dataset.x), Number(pin.dataset.y));
    const edge = PIN_PX / 2;

    if (at.x > edge && at.x < at.width - edge && at.y > PIN_PX + MARGIN
      && at.y < at.height - MARGIN) return;
    const { view } = camera;

    camera.go({
      ...view,
      x: Number(pin.dataset.x) - view.w / 2,
      y: Number(pin.dataset.y) - view.h / 2,
    });
  };

  // The picked town's whole outline in view (#409): a pin's height and
  // more of room around it, and more on a side where the zoom, a tag or
  // the ZIP field covers the map. The pin stands above its tip, so the
  // top keeps its height too.
  const frameTown = (town, pin) => {
    const box = svg.getBoundingClientRect();
    const bb = town.getBBox();

    if (!box.width || !box.height || !bb.width || !bb.height) {
      bringIn(pin);
      return;
    }

    const covers = [...map.querySelectorAll(
      ".map-zoom, .map-tag:not(.is-tip):not([hidden]), "
      + ".map-field:not([hidden])"
    )].map((el) => el.getBoundingClientRect());
    const base = {
      top: FIT_PAD_PX + PIN_PX,
      right: FIT_PAD_PX,
      bottom: FIT_PAD_PX,
      left: FIT_PAD_PX,
    };

    const { W, H } = camera.size;

    camera.go(fit(bb, box, clearance(box, covers, base), { w: W, h: H },
      FIT_MAX_ZOOM));
  };

  const show = (n, { focus = false } = {}) => {
    const card = map.querySelector(`[data-map-card="${n}"]`);
    const pin = pinOf(n);
    const row = rowOf(n);

    if (!card || !pin || !row) return;
    if (open === card) {
      close();
      return;
    }
    close();
    setLayer("places");
    open = card;
    card.hidden = false;
    pressed(String(n));
    outline(homeOf(pin));
    reveal(row);
    // SVG paints in source order: the selected pin goes on top.
    pin.parentNode.append(pin);
    const town = homeOf(pin);

    if (town) frameTown(town, pin);
    else bringIn(pin);
    if (focus) row.focus();
  };

  for (const pin of pins) {
    pin.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      show(pin.dataset.mapPin, { focus: true });
    });
  }

  for (const button of map.querySelectorAll("[data-map-show]")) {
    button.addEventListener("click", () => show(button.dataset.mapShow));
  }

  // A row and its pin light each other under a mouse.
  const link = (n, on) => {
    for (const el of [pinOf(n), rowOf(n)]) el?.toggleAttribute("data-hot", on);
  };

  for (const el of map.querySelectorAll("[data-map-show], [data-map-pin]")) {
    const n = () => el.dataset.mapShow || el.dataset.mapPin;

    el.addEventListener("pointerenter", (e) => {
      if (e.pointerType !== "touch") link(n(), true);
    });
    el.addEventListener("pointerleave", () => link(n(), false));
  }

  // Escape closes the open card and returns to its row.
  map.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !open) return;

    const n = open.dataset.mapCard;

    close();
    rowOf(n)?.focus();
  });

  // What ends while the page is open leaves the list and the map
  // (schedule.js), and Places frames the pins that remain.
  watchSeasons(map, (remaining) => {
    const before = pins.length;

    pins = remaining;
    if (open && !open.isConnected) {
      open = null;
      pressed(null);
      outline(null);
    }
    if (pins.length !== before && layer() === "places") {
      camera.go(camera.home());
    }
  });

  // The tag: the town, what we deliver there and the price (tag.mjs,
  // draw.js). "el" is the dropped pin's tag or the pointer's.
  const fill = (el, area) => drawTag(el, tagFacts({
    town: area.dataset.town,
    zip: zipAt(area),
    tone: toneAt(area),
    eggsOnly: area.classList.contains("is-eggs"),
    fee: Number(tag.dataset.fee),
    extra: Number(tag.dataset.extra),
  }), { mark: el === tag });

  // The tag beside the pointer, over a town, with a mouse.

  function hideTip() {
    tip.hidden = true;
  }

  svg.addEventListener("pointermove", (e) => {
    const area = layer() === "delivery" && e.pointerType === "mouse"
      && e.target.closest("[data-zip]");

    if (!area || dragging || zipAt(area) === picked) {
      hideTip();
      return;
    }

    const box = frame.getBoundingClientRect();

    fill(tip, area);
    tip.hidden = false;
    drawTip(tip, { x: e.clientX - box.left, y: e.clientY - box.top }, box);
  });
  svg.addEventListener("pointerleave", hideTip);

  // Puts a ZIP in the map's field, which answers and announces it, or
  // on a map without one announces it here. An empty ZIP clears.
  const check = (zip, tone) => {
    if (form) {
      const input = form.querySelector("[name='zip']");

      input.value = zip;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      document.dispatchEvent(new CustomEvent("nff:zip", {
        detail: { zip, tone },
      }));
    }
  };

  // Places: a tap on a pin opens its card; a tap anywhere else closes
  // one. Delivery: a tap on a town picks it, and a tap on the town
  // picked or on water clears the pick.
  const tap = (target) => {
    if (layer() === "places") {
      const pin = target.closest("[data-map-pin]");

      if (pin) show(pin.dataset.mapPin);
      else close();
      return;
    }

    const area = target.closest("[data-zip]");

    if (!area || zipAt(area) === picked) {
      if (picked) check("", "");
      return;
    }
    hideTip();
    check(zipAt(area), toneAt(area));
  };

  // Drags and pinches, from pointer events so mouse, pen and touch
  // share one path.
  const spread = () => {
    const [a, b] = [...pointers.values()];

    return Math.hypot(a.x - b.x, a.y - b.y);
  };

  const middle = () => {
    const [a, b] = [...pointers.values()];

    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };

  svg.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    startView = camera.view;
    startPoint = { x: e.clientX, y: e.clientY };
    dragging = false;
    if (pointers.size === 2) startSpread = spread();
  });

  svg.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const box = svg.getBoundingClientRect();
    const perPixel = camera.view.w / box.width;

    if (pointers.size === 2) {
      dragging = true;
      const m = middle();
      const factor = spread() / startSpread;
      const p = camera.toMap(m.x, m.y);

      camera.zoomAbout(factor, p.x, p.y, false);
      startSpread = spread();
      return;
    }

    const dx = e.clientX - startPoint.x;
    const dy = e.clientY - startPoint.y;

    if (!dragging && Math.hypot(dx, dy) < SLOP) return;
    if (camera.zoom() <= 1.01) return;
    if (!dragging) svg.setPointerCapture(e.pointerId);
    dragging = true;
    // The drag's pixels in the units of the view showing, as before
    // pannedBy, which reads them from the view it moves.
    camera.go(pannedBy(startView, { dx, dy }, startView.w / perPixel), false);
  });

  const up = (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (e.type === "pointerup" && !dragging && pointers.size === 0) {
      tap(e.target);
    }
    if (pointers.size === 0) {
      setTimeout(() => {
        dragging = false;
      });
    } else {
      startView = camera.view;
      const [rest] = [...pointers.values()];

      startPoint = rest;
    }
  };

  svg.addEventListener("pointerup", up);
  svg.addEventListener("pointercancel", up);

  // The dropped pin, from any ZIP check on the page.

  document.addEventListener("nff:zip", (e) => {
    const { zip, tone } = e.detail;
    const area = zip && tone
      && svg.querySelector(`[data-zip="z${CSS.escape(zip)}"]`);

    // SVG elements have no hidden property, so the attribute it is.
    if (!area) {
      picked = null;
      drop.setAttribute("hidden", "");
      tag.hidden = true;
      for (const p of picks) p.setAttribute("hidden", "");
      return;
    }

    picked = zip;
    setLayer("delivery");
    fill(tag, area);
    for (const p of picks) {
      p.setAttribute("d", area.getAttribute("d"));
      p.removeAttribute("hidden");
      p.dataset.tone = tone;
    }
    dropAt.dataset.x = area.dataset.x;
    dropAt.dataset.y = area.dataset.y;
    drop.dataset.tone = tone;

    // Hidden and shown again, with a layout between, the pin falls anew
    // and the tag fades in again.
    drop.setAttribute("hidden", "");
    tag.hidden = true;
    drop.getBoundingClientRect();
    drop.removeAttribute("hidden");
    tag.hidden = false;
    camera.apply();
  });

  // "See pickup spots", on a map with the Places layer; on one without,
  // the link goes to the home page's.
  tag.querySelector("[data-map-to-places]").addEventListener("click", (e) => {
    if (!tabs.length) return;
    e.preventDefault();
    setLayer("places");
    tabs.find((t) => t.dataset.mapLayer === "places").focus();
  });

  // #places and #places-scheduled open the Places layer, #place-… that
  // place's card (hashTarget, seasons.mjs).
  const follow = () => {
    const target = hashTarget(decodeURIComponent(location.hash.slice(1)),
      tabs.length > 0);

    if (!target) return;
    const pin = target.slug && map.querySelector(
      `[data-map-slug="${CSS.escape(target.slug)}"]`);

    setLayer("places");
    if (pin) show(pin.dataset.mapPin);
    frame.scrollIntoView({ block: "center" });
  };

  // A link to the section holding the map ("Check your ZIP code") is
  // a link to its ZIP field, which sits at the map's foot: if the jump
  // leaves the field in the window's lower part, or below it, bring
  // the field up to just past the middle, which keeps as much of the
  // map above it as fits (#606: at the fold, a taller page above
  // pushed it out of sight). A window tall enough to show the section
  // whole, the field in its upper part, stays where the jump put it.
  const toField = () => {
    const hash = decodeURIComponent(location.hash.slice(1));
    const at = hash && document.getElementById(hash);
    const input = form && form.querySelector("[name='zip']");

    if (!input || !at || !at.contains(map)) return;
    const { bottom } = input.getBoundingClientRect();

    if (bottom > innerHeight * 0.6) {
      scrollBy({ top: bottom - innerHeight * 0.55 });
    }
  };

  // A jump within the page scrolls smoothly: wait until it stops, two
  // frames at the same place, for a second and a half at most.
  const settled = (fn) => {
    const until = performance.now() + 1500;
    let last = null;
    const step = () => {
      if (scrollY === last || performance.now() > until) {
        fn();
        return;
      }
      last = scrollY;
      requestAnimationFrame(step);
    };

    requestAnimationFrame(step);
  };

  addEventListener("hashchange", () => {
    follow();
    settled(toField);
  });
  addEventListener("load", toField);
  // The first draw, and one on each resize (camera.js).
  camera.start();
  follow();
  // The list by the next date the farm attends (schedule.js).
  schedule(map, list, () => {
    if (layer() === "places") camera.go(camera.home());
  });
};

export const wireMaps = () => {
  for (const map of document.querySelectorAll("[data-map]")) wire(map);
};
