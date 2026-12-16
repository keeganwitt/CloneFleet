import { useEffect, useId, useRef, type ReactNode } from "react";

type Props = {
  title: string;
  summary?: string;
  children: ReactNode;
  closeLabel?: string;
  confirmDisabled?: boolean;
  danger?: boolean;
  onClose: () => void;
} & ({ confirmLabel: string; onConfirm: () => void } | { confirmLabel?: never; onConfirm?: never });

export function ReviewDialog({
  title,
  summary,
  children,
  closeLabel = "Back to selection",
  confirmLabel,
  confirmDisabled,
  danger,
  onConfirm,
  onClose,
}: Props) {
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    element?.showModal();
    closeButton.current?.focus();
    return () => {
      element?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  return (
    <dialog
      className="review-dialog"
      ref={dialog}
      aria-labelledby={heading}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <h2 id={heading}>{title}</h2>
        {summary && <p className="muted">{summary}</p>}
      </header>
      <div className="review-body">{children}</div>
      <footer>
        <button type="button" ref={closeButton} onClick={onClose}>
          {closeLabel}
        </button>
        {onConfirm && (
          <button
            type="button"
            className={danger ? "danger-button" : "primary-button"}
            disabled={confirmDisabled}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        )}
      </footer>
    </dialog>
  );
}
