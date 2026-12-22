export interface Pt {
  x: number;
  y: number;
}

/** Page corners in source-image pixels: top-left, top-right, bottom-right, bottom-left. */
export type Corners = [Pt, Pt, Pt, Pt];

export type FilterMode = 'original' | 'enhance' | 'grey' | 'bw';
export type Rotation = 0 | 90 | 180 | 270;

export interface PageEdit {
  corners: Corners;
  filter: FilterMode;
  brightness: number; // -100..100
  contrast: number; // -100..100
  rotation: Rotation;
  /** Straighten bent pages (on unless false). */
  curve?: boolean;
  /** Paint over fingertips at the page's edge (on unless false). */
  fingers?: boolean;
}

export type Extras = Pick<PageEdit, 'curve' | 'fingers'>;

export interface Page {
  id: string;
  /** The photo as taken (already shrunk if it was huge). Kept so the page can be re-edited. */
  source: Blob;
  sourceWidth: number;
  sourceHeight: number;
  /** Lens focal length as a fraction of the photo's diagonal, if the photo said. */
  lens?: number;
  edit: PageEdit;
  /** The finished, flattened and filtered page. */
  output: Blob;
  outputWidth: number;
  outputHeight: number;
  thumb: Blob;
  /** Words read from the page and where they sit, for searchable PDFs. */
  words?: PageText;
}

/** A word and its box, as fractions (0..1) of the finished page. */
export interface Word {
  t: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface PageText {
  langs: string;
  lines: Word[][];
}

export interface ScanDoc {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  pages: Page[];
  text: string;
}

export interface DocSummary {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  pageCount: number;
  /** Space the document takes on this device. Missing on ones saved by older versions. */
  bytes?: number;
  thumb: Blob | null;
}

export type WorkerRequest =
  | { type: 'init' }
  | { type: 'detect'; image: ImageData }
  | { type: 'refine'; image: ImageData; corners: Corners }
  | { type: 'warp'; image: ImageData; corners: Corners; maxSize: number; lens?: number; extras?: Extras }
  | {
      type: 'filter';
      image: ImageData;
      /** Same key = same picture, so the worker may reuse its cleaned-up copy. */
      key?: string;
      filter: FilterMode;
      brightness: number;
      contrast: number;
      rotation: Rotation;
    }
  | {
      type: 'process';
      image: ImageData;
      corners: Corners;
      maxSize: number;
      lens?: number;
      extras?: Extras;
      filter: FilterMode;
      brightness: number;
      contrast: number;
      rotation: Rotation;
    };
