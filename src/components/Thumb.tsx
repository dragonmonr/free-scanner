import { useObjectUrl } from '../lib/useObjectUrl';

export function Thumb({ blob, className, alt = '' }: { blob: Blob | null; className?: string; alt?: string }) {
  const url = useObjectUrl(blob);
  if (!url) return <div className={className} aria-hidden="true" />;
  return <img className={className} src={url} alt={alt} loading="lazy" />;
}
