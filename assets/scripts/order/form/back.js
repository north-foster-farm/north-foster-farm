// Back from the placed panel (#1088): the browser's Back button and
// the panel's own button both return to the order page, never the
// page before it. Placing an order marks the order page's history
// entry and adds one for the panel, so Back stays on the page. Only a
// `popstate` that lands on the marked entry loads the page afresh: a
// link to a spot on the page (the skip link, the side nav) fires one
// too, and must leave the panel alone. The draft is already cleared
// (OrderForm.paid), so the fresh page has an empty cart and the placed
// order has no form left to send again.

const FRESH = "fresh";
const PLACED = "placed";

const marked = (state) => state?.nffOrder;
const fresh = () => { location.replace(location.pathname); };

const onPop = (event) => {
  if (marked(event.state) === FRESH) fresh();
};

// On the panel's own entry, going back undoes it as Back does. Past a
// same-page link, going back would only undo that link.
const goBack = (event) => {
  event.preventDefault();
  if (marked(history.state) === PLACED) history.back();
  else fresh();
};

// `link` is the panel's button back. Called once the panel shows.
export const placedHistory = (link) => {
  history.replaceState({ nffOrder: FRESH }, "", location.pathname);
  history.pushState({ nffOrder: PLACED }, "", location.pathname);
  window.addEventListener("popstate", onPop);
  link?.addEventListener("click", goBack);
};
