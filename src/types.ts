export type BookKind = 'comic' | 'novel' | 'pdf';
export type BookForm = 'paperback' | 'hardcover';
export type PaperType = 'news' | 'coated' | 'antique' | 'wove';
export type LightMood = 'day' | 'lamp' | 'night';
export type KindFilter = 'all' | BookKind;

export interface OutlineItem {
  title: string;
  page: number;
  depth: number;
}

export interface ComicSource {
  name: string;
  w: number;
  h: number;
  wide: boolean;
  coverWide?: boolean;
}

export interface ComicPageSpec {
  src: number;
  crop: 'full' | 'left' | 'right';
}

export interface BookRecord {
  id: string;
  path: string;
  fileName: string;
  kind: BookKind;
  format: string;
  title: string;
  author: string;
  series: string;
  pageCount: number;
  aspect: number;
  rtl: boolean;
  spreadOffset: number;
  form: BookForm;
  paperType: PaperType;
  coverColor: string;
  hasCover: boolean;
  currentSpread: number;
  sizeBytes: number;
  fingerprint: string;
  outline: OutlineItem[];
  addedAt: number;
  openedAt: number;
}

export interface BookmarkRecord {
  id: number;
  bookId: string;
  spread: number;
  label: string;
  createdAt: number;
}

export interface LibrarySnapshot {
  books: BookRecord[];
}

export interface BookOpenPayload {
  book: BookRecord;
  sources: ComicSource[];
  pages: ComicPageSpec[];
  bookmarks: BookmarkRecord[];
}

export interface BookPrefsPatch {
  title?: string;
  author?: string;
  rtl?: boolean;
  spreadOffset?: number;
  form?: BookForm;
  paperType?: PaperType;
}

export interface PdfMetaSyncPayload {
  kind: 'comic' | 'pdf';
  title?: string;
  author?: string;
  pageCount: number;
  aspect: number;
  rtl: boolean;
  spreadOffset: number;
  form: BookForm;
  paperType: PaperType;
  coverColor: string;
  hasCover: boolean;
  fingerprint: string;
  sources: ComicSource[];
  outline: OutlineItem[];
}

export interface ImportReport {
  added: number;
  skipped: number;
  failed: number;
  total: number;
}
