import { useEffect, useState } from 'react';

/** Gives a temporary URL for a Blob, and frees it when the blob changes or the screen closes. */
export function useObjectUrl(blob: Blob | null | undefined): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!blob) {
      setUrl(undefined);
      return;
    }
    const u = URL.createObjectURL(blob);
    setUrl(u);
    // Free it a moment later rather than at once: an <img> that is still
    // loading this URL when the screen redraws would otherwise fail.
    return () => {
      setTimeout(() => URL.revokeObjectURL(u), 4000);
    };
  }, [blob]);
  return url;
}
