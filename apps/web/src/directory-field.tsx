import { useEffect, useRef, useState } from 'react';
import { createApi } from './api';
import { Button } from './button';

const api = createApi();

export function DirectoryField({
  id,
  label,
  value,
  onChange,
  active = true,
  children,
}: {
  id: string;
  label: string;
  value?: string;
  onChange?: (value: string) => void;
  active?: boolean;
  children: React.ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  const change = useRef(onChange);
  useEffect(() => {
    change.current = onChange;
  }, [onChange]);
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!active) {
      request.current?.abort();
      request.current = null;
      setPending(false);
      setMessage('');
    }
  }, [active]);
  async function browse() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setMessage('');
    try {
      const result = await api.selectDirectory(
        input.current?.value || undefined,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (result.status === 'selected' && input.current) {
        if (change.current) change.current(result.path);
        else input.current.value = result.path;
        setMessage('Folder selected.');
      } else setMessage('Folder selection cancelled. Path unchanged.');
    } catch (cause) {
      if (!controller.signal.aborted)
        setMessage(
          `${cause instanceof Error ? cause.message : 'Native folder selection failed'}. Enter an absolute path manually or retry Browse after resolving the error.`,
        );
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setPending(false);
      }
    }
  }
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <div className="directory-input">
        <input
          ref={input}
          id={id}
          name="path"
          value={value}
          onChange={onChange ? (event) => onChange(event.target.value) : undefined}
          maxLength={4096}
          pattern="/.*"
          placeholder="/home/you/projects/my-app"
          aria-describedby={`${id}-help`}
        />
        <Button type="button" variant="secondary" disabled={pending} onClick={browse}>
          Browse
        </Button>
      </div>
      <p id={`${id}-help`} className="fine">
        {children}
      </p>
      <output aria-live="polite">
        {pending ? 'Choose a folder on the workstation desktop.' : message}
      </output>
    </>
  );
}
