import { useCallback, useEffect, useRef, useState } from 'react';
import { cn } from './lib/utils';

const TOAST_MS = 2500;

/** A minimal toast: sonner injects a <style> tag, which the CSP blocks. */
export const useToast = () => {
  const [toast, setToast] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const show = useCallback((message: string) => {
    clearTimeout(timer.current);
    setToast(message);
    timer.current = setTimeout(() => setToast(null), TOAST_MS);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { toast, show };
};

export function Toast({ message }: { message: string | null }) {
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-4 flex justify-center px-4"
    >
      {message && (
        <div
          role="status"
          className={cn(
            'toast max-w-full truncate rounded-lg border border-border bg-popover px-3 py-2 font-mono text-xs text-popover-foreground shadow-lg',
            'animate-in fade-in slide-in-from-bottom-2',
          )}
        >
          {message}
        </div>
      )}
    </div>
  );
}
