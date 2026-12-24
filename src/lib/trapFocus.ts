const FOCUSABLE = 'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])';

/**
 * Ref callback for modal dialogs: `<div role="dialog" tabIndex={-1} ref={trapFocus}>`.
 * Moves keyboard focus into the dialog, keeps Tab inside it, and restores focus on close.
 */
export function trapFocus(dialog: HTMLElement | null) {
  if (!dialog) return;
  const previouslyFocused = document.activeElement as HTMLElement | null;
  dialog.focus({ preventScroll: true });

  const handleTab = (e: KeyboardEvent) => {
    if (e.key !== 'Tab') return;
    const focusable = dialog.querySelectorAll<HTMLElement>(FOCUSABLE);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;

    if (e.shiftKey && (active === first || active === dialog)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  dialog.addEventListener('keydown', handleTab);
  return () => {
    dialog.removeEventListener('keydown', handleTab);
    previouslyFocused?.focus({ preventScroll: true });
  };
}
