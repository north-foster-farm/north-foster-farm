// Back from the placed panel (#1088): the browser's Back button and
// the panel's own button both return to the order page, never the
// page before it. Placing an order adds a history entry for the
// panel, so Back stays on the page and fires `popstate`. The page then
// loads afresh: the draft is already cleared (OrderForm.paid), so the
// cart is empty and the placed order has no form left to send again.

const fresh = () => { location.replace(location.pathname); };

// `link` is the panel's button back. Called once the panel shows.
export const placedHistory = (link) => {
  history.replaceState(null, "", location.pathname);
  history.pushState({ placed: true }, "", location.pathname);
  window.addEventListener("popstate", fresh, { once: true });

  if (!link) return;
  link.addEventListener("click", (e) => {
    e.preventDefault();
    history.back();
  });
};
