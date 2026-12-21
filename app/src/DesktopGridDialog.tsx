import { useLayoutEffect, useRef, type ReactNode } from "react";
import "./desktopGrid.css";

/** Keeps the grid in the desktop theme but out of the card's clipping region.
 * Native dialogs stack in the top layer; a result/editor opened from the grid
 * receives Escape before the grid does. */
export function DesktopGridDialog({
  children,
  onClose,
}: {
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const opener = document.activeElement;
    dialog.showModal();
    // Focus only after showModal; autoFocus on a child can steal the opener
    // before this layout effect in implementations that focus closed dialogs.
    dialog.querySelector<HTMLButtonElement>(".desktop-grid-back")?.focus({ preventScroll: true });
    return () => {
      if (dialog.open) dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="desktop-grid-dialog"
      aria-label="Сетка назначений"
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}
