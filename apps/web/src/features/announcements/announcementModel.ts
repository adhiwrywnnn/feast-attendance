export interface AnnouncementRecord {
  AnnouncementID?: string;
  Title?: string;
  BodyHtml?: string;
  Audience?: string;
  Read?: boolean | number | string;
  PublishedAt?: string | number | Date;
  CreatedAt?: string | number | Date;
  AuthorName?: string;
  Author?: string;
  ExpiresAt?: string | number | Date;
}

export interface AnnouncementView {
  id: string;
  title: string;
  bodyHtml: string;
  read: boolean;
  audienceLabel: string;
  publishedLabel: string;
  author: string;
  expiresLabel: string;
}

function isRead(value: AnnouncementRecord['Read']): boolean {
  return value === true || value === 1 || (typeof value === 'string' && value.toLowerCase() === 'true');
}

function audienceLabel(value: string | undefined): string {
  if (!value || value === 'ALL') return 'Semua';
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.filter((part): part is string => typeof part === 'string').join(', ') || value;
    }
  } catch {
    // Legacy rows may contain a department name instead of a JSON array.
  }
  return value;
}

function validDate(value: string | number | Date | undefined): Date | null {
  if (value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function formatDateTime(value: string | number | Date | undefined): string {
  const date = validDate(value);
  if (!date) return '—';
  const day = new Intl.DateTimeFormat('id-ID', {
    day: '2-digit', month: 'short', timeZone: 'Asia/Makassar',
  }).format(date);
  const time = new Intl.DateTimeFormat('id-ID', {
    hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Makassar',
  }).format(date);
  return `${day} · ${time}`;
}

function formatDate(value: string | number | Date | undefined): string {
  const date = validDate(value);
  return date ? new Intl.DateTimeFormat('id-ID', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Makassar',
  }).format(date) : '';
}

export function toAnnouncementView(row: AnnouncementRecord): AnnouncementView {
  return {
    id: String(row.AnnouncementID || ''),
    title: String(row.Title || 'Pengumuman'),
    // The GAS service sanitizes this field to p, b, strong, i, em, u, a, ul,
    // ol, li, and br. Keep the rich-text contract while rendering only data
    // returned by that authenticated service.
    bodyHtml: String(row.BodyHtml || ''),
    read: isRead(row.Read),
    audienceLabel: audienceLabel(row.Audience),
    publishedLabel: formatDateTime(row.PublishedAt || row.CreatedAt),
    author: String(row.AuthorName || row.Author || ''),
    expiresLabel: formatDate(row.ExpiresAt),
  };
}
