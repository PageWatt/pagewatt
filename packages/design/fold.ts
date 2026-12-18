/**
 * Folds a top bar into its menu button whenever its items don't fit on one line, whatever the screen
 * width: more links, a long organization name or a translated label never make items overlap.
 * Sets `data-compact` on `bar` (the CSS folds on it, like the narrow-screen media query); `row` is the
 * element whose children must fit. While measuring, `data-measure` stops every item from shrinking.
 */
export function foldWhenFull(bar: HTMLElement, row: HTMLElement = bar, onChange?: (compact: boolean) => void): void {
  let busy = false;
  const fit = () => {
    if (busy) return;
    busy = true;
    const was = bar.hasAttribute('data-compact');
    bar.removeAttribute('data-compact');
    bar.setAttribute('data-measure', '');
    const full = row.scrollWidth > row.clientWidth + 1;
    bar.removeAttribute('data-measure');
    bar.toggleAttribute('data-compact', full);
    if (full !== was) onChange?.(full);
    busy = false;
  };
  new ResizeObserver(fit).observe(row);
  new MutationObserver(fit).observe(bar, { childList: true, subtree: true, characterData: true });
  document.fonts?.ready.then(fit);
  fit();
}
