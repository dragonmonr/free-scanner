import { IconCheck, IconScan } from '../components/Icons';
import { Thumb } from '../components/Thumb';
import type { Page } from '../lib/types';

interface Props {
  /** All pages of the document being filled. */
  pages: Page[];
  /** Pages added in this batch so far. */
  added: number;
  /** Photos still being cropped and cleaned up. */
  pending: number;
  failed: number;
  onNext: () => void;
  onDone: () => void;
}

// Batch scanning where the device's own camera is used (iPhone and iPad).
// That camera hands back one photo at a time, so between shots this screen
// offers a big "Next page" button that opens it again.
export default function BatchScreen({ pages, added, pending, failed, onNext, onDone }: Props) {
  const recent = pages.slice(-Math.max(0, added)).slice(-6);
  const total = added + pending;

  return (
    <div className="batch-screen">
      <div className="topbar">
        <h1 style={{ marginLeft: 8 }}>Batch scan</h1>
      </div>

      <div className="batch-body">
        <p className="batch-count" role="status">
          {total === 0
            ? 'Take a photo of the first page.'
            : `${total} page${total === 1 ? '' : 's'} so far${pending ? `, ${pending} still being cleaned up` : ''}.`}
        </p>
        {failed > 0 && (
          <p className="batch-failed">
            {failed} photo{failed === 1 ? '' : 's'} couldn't be added.
          </p>
        )}

        <div className="batch-strip">
          {recent.map((p, i) => (
            <div className="batch-tile" key={p.id}>
              <Thumb blob={p.thumb} alt={`Page ${pages.length - recent.length + i + 1}`} />
            </div>
          ))}
          {Array.from({ length: Math.min(pending, 3) }, (_, i) => (
            <div className="batch-tile working" key={`w${i}`} aria-label="Cleaning up a page">
              <div className="spinner" />
            </div>
          ))}
        </div>

        <p className="hint" style={{ textAlign: 'center' }}>
          Each page is cropped and cleaned up for you. You can fix any of them afterwards.
        </p>
      </div>

      <div className="scan-dock">
        <button className="scan-big" onClick={onNext}>
          <IconScan /> {total === 0 ? 'Take photo' : 'Next page'}
        </button>
        <button className="btn block" onClick={onDone}>
          <IconCheck /> {total === 0 ? 'Cancel' : `Done (${total} page${total === 1 ? '' : 's'})`}
        </button>
      </div>
    </div>
  );
}
