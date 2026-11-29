import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { RpcClient } from '../../services/rpcClient';
import { createAnnouncementService } from '../../services/announcementService';
import { toAnnouncementView, type AnnouncementView } from './announcementModel';
import { Icon } from '../../shared/Icon';

interface AnnouncementsPageProps {
  rpcClient: RpcClient;
  onUnreadCount: (count: number) => void;
}

function AnnouncementBody({ html }: { html: string }) {
  return <div style={{ lineHeight: 1.7, fontSize: 13 }} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function AnnouncementsPage({ rpcClient, onUnreadCount }: AnnouncementsPageProps) {
  const service = useMemo(() => createAnnouncementService(rpcClient), [rpcClient]);
  const [items, setItems] = useState<AnnouncementView[]>([]);
  const [selected, setSelected] = useState<AnnouncementView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const markingRead = useRef(new Set<string>());

  useEffect(() => {
    let active = true;
    service.list()
      .then((rows) => { if (active) setItems((rows || []).map(toAnnouncementView)); })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Gagal memuat pengumuman.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [service]);

  useEffect(() => {
    onUnreadCount(items.filter((item) => !item.read).length);
  }, [items, onUnreadCount]);

  useEffect(() => {
    if (!selected) return undefined;
    function onKeyDown(event: KeyboardEvent | globalThis.KeyboardEvent) {
      if (event.key === 'Escape') setSelected(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selected]);

  function openAnnouncement(item: AnnouncementView) {
    setSelected(item);
    if (item.read || !item.id || markingRead.current.has(item.id)) return;
    markingRead.current.add(item.id);
    void service.markRead(item.id)
      .then(() => {
        setItems((current) => current.map((entry) => entry.id === item.id ? { ...entry, read: true } : entry));
        setSelected((current) => current?.id === item.id ? { ...current, read: true } : current);
      })
      .catch(() => {
        // Opening the announcement is still useful if the read marker fails.
      })
      .finally(() => markingRead.current.delete(item.id));
  }

  function onCardKeyDown(event: KeyboardEvent<HTMLElement>, item: AnnouncementView) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openAnnouncement(item);
    }
  }

  return (
    <>
      <div className="page-head">
        <div><h1>Pengumuman</h1><div className="sub">Info terbaru dari admin</div></div>
      </div>
      <div className="card">
        <div id="ann-list">
          {loading ? <div className="section-loader" role="status" aria-label="Memuat pengumuman"><div className="spinner" /></div> : null}
          {!loading && error ? <div className="card-body text-2" role="alert">Gagal memuat: {error}</div> : null}
          {!loading && !error && items.length === 0 ? (
            <div className="dt-empty"><Icon name="announcement" /><div>Belum ada pengumuman.</div></div>
          ) : null}
          {!loading && !error && items.length > 0 ? items.map((item) => (
            <article
              key={item.id}
              className="card ann-card"
              role="button"
              tabIndex={0}
              aria-label={`${item.title}${item.read ? '' : ', Baru'}`}
              onClick={() => openAnnouncement(item)}
              onKeyDown={(event) => onCardKeyDown(event, item)}
              style={{
                marginBottom: 'var(--sp-4)',
                borderLeft: `3px solid ${item.read ? 'var(--c-border)' : 'var(--c-primary)'}`,
                cursor: 'pointer',
                background: item.read ? undefined : 'var(--c-primary-100)',
              }}
            >
              <div className="card-head">
                <h3 style={{ fontWeight: item.read ? undefined : 700 }}>
                  {!item.read ? <span aria-hidden="true" style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: 'var(--c-primary)', marginRight: 6 }} /> : null}
                  {item.title}
                  {!item.read ? <span className="badge badge-success" style={{ marginLeft: 6 }}>Baru</span> : null}
                </h3>
                <span className="badge badge-info">{item.audienceLabel}</span>
              </div>
              <div className="card-body">
                <AnnouncementBody html={item.bodyHtml} />
                <div className="text-2" style={{ fontSize: 11, marginTop: 10 }}>
                  {item.publishedLabel} · oleh {item.author || 'Admin'}{item.expiresLabel ? ` · Kadaluarsa ${item.expiresLabel}` : ''}
                </div>
              </div>
            </article>
          )) : null}
        </div>
      </div>

      {selected ? (
        <div
          className="modal-backdrop show"
          role="presentation"
          onMouseDown={(event) => { if (event.target === event.currentTarget) setSelected(null); }}
        >
          <section className="modal md" role="dialog" aria-modal="true" aria-labelledby="announcement-dialog-title">
            <header className="modal-head">
              <h2 id="announcement-dialog-title">{selected.title}</h2>
              <button type="button" className="icon-btn" aria-label="Tutup" onClick={() => setSelected(null)}>
                <Icon name="close" />
              </button>
            </header>
            <div className="modal-body">
              <div style={{ lineHeight: 1.7 }}><AnnouncementBody html={selected.bodyHtml} /></div>
              <div className="text-2" style={{ fontSize: 11, marginTop: 12 }}>
                {selected.audienceLabel} · {selected.expiresLabel ? `Kadaluarsa ${selected.expiresLabel}` : 'Tanpa kadaluarsa'} · oleh {selected.author || 'Admin'}
              </div>
            </div>
            <footer className="modal-foot">
              <button type="button" className="btn btn-outline" onClick={() => setSelected(null)}>Tutup</button>
            </footer>
          </section>
        </div>
      ) : null}
    </>
  );
}
