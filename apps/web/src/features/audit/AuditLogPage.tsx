import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RpcClient } from '../../services/rpcClient';
import { createAuditLogService, toAuditLogView, type AuditLogView } from '../../services/auditService';
import { Icon } from '../../shared/Icon';

interface AuditLogPageProps {
  rpcClient: RpcClient;
}

type SortKey = 'timestamp' | 'actor' | 'role' | 'action' | 'target';

function formatDateTime(value: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    timeZone: 'Asia/Makassar', hourCycle: 'h23',
  }).format(date);
}

export function AuditLogPage({ rpcClient }: AuditLogPageProps) {
  const service = useMemo(() => createAuditLogService(rpcClient), [rpcClient]);
  const [items, setItems] = useState<AuditLogView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<AuditLogView | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; direction: 1 | -1 }>({ key: 'timestamp', direction: -1 });

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const rows = await service.list();
      setItems((rows || []).map(toAuditLogView));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Gagal memuat audit log.');
    } finally {
      setLoading(false);
    }
  }, [service]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!selected) return undefined;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setSelected(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selected]);

  const rows = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase('id-ID');
    return items.filter((item) => !normalized
      || [item.actor, item.action, item.target].some((value) => value.toLocaleLowerCase('id-ID').includes(normalized)))
      .sort((left, right) => {
        const a = left[sort.key];
        const b = right[sort.key];
        const compared = sort.key === 'timestamp'
          ? (Date.parse(a) || 0) - (Date.parse(b) || 0)
          : a.localeCompare(b, 'id-ID', { numeric: true, sensitivity: 'base' });
        return compared * sort.direction;
      });
  }, [items, query, sort]);

  function toggleSort(key: SortKey) {
    setSort((current) => current.key === key
      ? { key, direction: current.direction === 1 ? -1 : 1 }
      : { key, direction: key === 'timestamp' ? -1 : 1 });
  }

  function sortHeader(key: SortKey, label: string) {
    const active = sort.key === key;
    return <th className="sortable" aria-sort={active ? (sort.direction === 1 ? 'ascending' : 'descending') : 'none'}>
      <button type="button" onClick={() => toggleSort(key)} style={{ border: 0, background: 'transparent', color: 'inherit', font: 'inherit', letterSpacing: 'inherit', textTransform: 'inherit', cursor: 'pointer', padding: 0 }}>
        {label}<span className="sort-ind" aria-hidden="true">{active ? (sort.direction === 1 ? '↑' : '↓') : '↕'}</span>
      </button>
    </th>;
  }

  return (
    <>
      <div className="page-head"><div><h1>Audit Log</h1><div className="sub">Log aktivitas sistem · read-only</div></div></div>
      <section className="card" aria-label="Audit log">
        <div className="dt-toolbar">
          <input className="input search" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Cari actor / action / target..." aria-label="Cari audit log" />
          <span className="spacer" /><span className="text-2" style={{ fontSize: 12 }}>{rows.length} aktivitas</span>
        </div>
        {loading ? <div className="section-loader" role="status" aria-label="Memuat audit log"><div className="spinner" /></div> : null}
        {!loading && error ? <div className="card-body" role="alert"><div className="dt-empty"><Icon name="warning" /><div>{error}</div><button type="button" className="btn btn-outline btn-sm" onClick={() => void load()}>Coba lagi</button></div></div> : null}
        {!loading && !error && rows.length === 0 ? <div className="dt-empty"><Icon name="reports" /><div>{items.length ? 'Tidak ada aktivitas yang sesuai.' : 'Belum ada aktivitas.'}</div></div> : null}
        {!loading && !error && rows.length > 0 ? <div className="dt-wrap"><table className="dt">
          <thead><tr>
            {sortHeader('timestamp', 'Waktu')}{sortHeader('actor', 'Actor')}
            {sortHeader('role', 'Role')}{sortHeader('action', 'Action')}{sortHeader('target', 'Target')}
            <th aria-label="Tindakan" />
          </tr></thead>
          <tbody>{rows.map((item) => <tr key={item.id}>
            <td className="mono">{formatDateTime(item.timestamp)}</td><td>{item.actor || '—'}</td>
            <td><span className="badge badge-neutral">{item.role || '—'}</span></td>
            <td className="mono" style={{ fontSize: 11.5 }}>{item.action || '—'}</td>
            <td style={{ maxWidth: 360, overflowWrap: 'anywhere' }}>{item.target || '—'}</td>
            <td><button type="button" className="btn btn-ghost btn-icon" title="Detail" aria-label={`Detail log ${item.id}`} onClick={() => setSelected(item)}><Icon name="search" /></button></td>
          </tr>)}</tbody>
        </table></div> : null}
      </section>
      {selected ? <div className="modal-backdrop show" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelected(null); }}>
        <section className="modal md" role="dialog" aria-modal="true" aria-labelledby="audit-dialog-title">
          <header className="modal-head"><h2 id="audit-dialog-title">Detail Log</h2><button type="button" className="icon-btn" aria-label="Tutup" onClick={() => setSelected(null)}><Icon name="close" /></button></header>
          <div className="modal-body">
            <div className="field"><label>Waktu</label><div className="mono">{formatDateTime(selected.timestamp)}</div></div>
            <div className="field"><label>Actor</label><div>{selected.actor || '—'}{selected.role ? ` (${selected.role})` : ''}</div></div>
            <div className="field"><label>Action</label><div className="mono">{selected.action || '—'}</div></div>
            <div className="field"><label>Target</label><div style={{ overflowWrap: 'anywhere' }}>{selected.target || '—'}</div></div>
          </div>
          <footer className="modal-foot"><button type="button" className="btn btn-outline" onClick={() => setSelected(null)}>Tutup</button></footer>
        </section>
      </div> : null}
    </>
  );
}
