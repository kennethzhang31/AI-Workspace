import { X } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';

export function Modal({
  title,
  id,
  open,
  pending,
  onClose,
  className = '',
  children,
}: {
  title: string;
  id: string;
  open: boolean;
  pending: boolean;
  onClose: () => void;
  /** Extra classes for a page that styles its dialogs; the base look stays shared. */
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || !open) return;
    const trigger = document.activeElement;
    dialog.showModal();
    dialog.querySelector('input')?.focus();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
      else document.querySelector<HTMLElement>('nav a[aria-current="page"]')?.focus();
    };
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={`project-dialog ${className}`.trim()}
      aria-labelledby={`${id}-heading`}
      onClose={onClose}
      onCancel={(event) => {
        if (pending) event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Tab') return;
        const controls = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            'button, input, textarea, select, summary, [href], [tabindex]',
          ),
        ].filter(
          (element) =>
            element.tabIndex >= 0 &&
            !element.matches(':disabled') &&
            element.getClientRects().length,
        );
        const first = controls[0];
        const last = controls.at(-1);
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }}
    >
      <header className="section-title">
        <h2 id={`${id}-heading`}>{title}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label={`Close ${title.toLowerCase()}`}
          disabled={pending}
          onClick={onClose}
        >
          <X size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </header>
      {children}
    </dialog>
  );
}
