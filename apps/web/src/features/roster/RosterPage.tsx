import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AuthProfile } from '../auth/authModel';
import type { RpcClient } from '../../services/rpcClient';
import { createRosterService } from '../../services/rosterService';
import { buildRosterDates, rosterShiftClass, toRosterView, type RosterView } from './rosterModel';
import { Icon } from '../../shared/Icon';

interface RosterPageProps {
  profile: AuthProfile;
  rpcClient: RpcClient;
}

interface SelectedCell {
  employeeId: string;
  dayIndex: number;
  date: string;
}

function formatDate(value: string): string {
  if (!value) return '—';
  const date = new Date(`${value}T00:00:00+08:00`);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('id-ID', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Makassar' }).format(date)
    : value;
}

function activeShift(value: unknown): boolean {
  return value === true || value === 1 || String(value || '').toLowerCase() === 'true';
}

export function RosterPage({ profile, rpcClient }: RosterPageProps) {
  const service = useMemo(() => createRosterService(rpcClient), [rpcClient]);
  const now = new Date();
  const [period, setPeriod] = useState(() => {
    const monthIndex = now.getDate() >= 26 ? (now.getMonth() + 1) % 12 : now.getMonth();
    const year = now.getFullYear() + (now.getDate() >= 26 && now.getMonth() === 11 ? 1 : 0);
    return { monthIndex, year };
  });
  const [reloadVersion, setReloadVersion] = useState(0);
  const [roster, setRoster] = useState<RosterView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedCell, setSelectedCell] = useState<SelectedCell | null>(null);
  const [shiftCodes, setShiftCodes] = useState<string[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);
  const pickerRequest = useRef(0);
  const canEdit = profile.role === 'Administrator' || profile.role === 'Manager';
  const isEmployee = profile.role === 'Employee';
  const dates = useMemo(() => buildRosterDates(period.monthIndex, period.year), [period]);
  const monthLabel = new Date(period.year, period.monthIndex, 1).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
  const periodRange = dates.length ? `${formatDate(dates[0].date)} — ${formatDate(dates[dates.length - 1].date)}` : '';

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    setRoster(null);
    service.get(period.monthIndex, period.year)
      .then((response) => {
        if (!active) return;
        const next = toRosterView(response || {});
        if (next.daysInPeriod !== dates.length || !Array.isArray(response?.rows)) {
          throw new Error('Respons roster tidak valid dari server. Silakan muat ulang dan coba kembali.');
        }
        setRoster(next);
      })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Gagal memuat roster.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [service, period.monthIndex, period.year, dates.length, reloadVersion]);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!selectedCell) return undefined;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !saving) {
        pickerRequest.current += 1;
        setSelectedCell(null);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedCell, saving]);

  const moveMonth = useCallback((direction: -1 | 1) => {
    setPeriod((current) => {
      const date = new Date(current.year, current.monthIndex + direction, 1);
      return { monthIndex: date.getMonth(), year: date.getFullYear() };
    });
  }, []);

  async function openShiftPicker(employeeId: string, dayIndex: number, date: string) {
    if (!canEdit) return;
    const request = ++pickerRequest.current;
    setSelectedCell({ employeeId, dayIndex, date });
    setPickerLoading(true);
    setShiftCodes([]);
    try {
      const shifts = await service.shifts();
      if (request !== pickerRequest.current) return;
      const codes = [...new Set((shifts || []).filter((shift) => activeShift(shift.Active)).map((shift) => String(shift.Code || '').trim().toUpperCase()).filter(Boolean))];
      setShiftCodes([...codes, 'OFF']);
    } catch (reason) {
      if (request === pickerRequest.current) {
        setSelectedCell(null);
        setToast({ kind: 'error', message: reason instanceof Error ? reason.message : 'Gagal memuat daftar shift.' });
      }
    } finally {
      if (request === pickerRequest.current) setPickerLoading(false);
    }
  }

  async function saveShift(code: string) {
    if (!selectedCell || saving || !roster) return;
    setSaving(true);
    try {
      await service.setShift(selectedCell.employeeId, selectedCell.date, code);
      setRoster((current) => current ? {
        ...current,
        rows: current.rows.map((row) => row.employee.id === selectedCell.employeeId
          ? { ...row, days: row.days.map((day, index) => index === selectedCell.dayIndex ? code : day) }
          : row),
      } : current);
      setSelectedCell(null);
      setToast({ kind: 'success', message: 'Shift diperbarui.' });
    } catch (reason) {
      setToast({ kind: 'error', message: reason instanceof Error ? reason.message : 'Gagal memperbarui shift.' });
    } finally {
      setSaving(false);
    }
  }

  function closePicker() {
    if (saving) return;
    pickerRequest.current += 1;
    setSelectedCell(null);
  }

  const noRowsMessage = isEmployee ? 'Belum ada roster untuk Anda pada periode ini.' : 'Belum ada karyawan aktif untuk periode ini.';

  return (
    <>
      <div className="page-head">
        <div><h1>{isEmployee ? 'Shift Saya' : 'Monthly Shift Roster'}</h1><div className="sub">{isEmployee ? 'Jadwal shift Anda' : 'Jadwal shift karyawan'} · Periode {periodRange}</div></div>
      </div>
      <section className="card" aria-label="Shift roster">
        <header className="card-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-2)' }}>
            <button type="button" className="icon-btn" style={{ transform: 'rotate(180deg)' }} aria-label="Periode sebelumnya" onClick={() => moveMonth(-1)}><Icon name="chevronRight" /></button>
            <h3 style={{ minWidth: 150, textAlign: 'center', margin: '0 var(--sp-1)', textTransform: 'capitalize' }}>{monthLabel}</h3>
            <button type="button" className="icon-btn" aria-label="Periode berikutnya" onClick={() => moveMonth(1)}><Icon name="chevronRight" /></button>
          </div>
        </header>
        <div className="card-body">
          {loading ? <div className="section-loader" role="status" aria-label="Memuat roster"><div className="spinner" /></div> : null}
          {!loading && error ? <div className="dt-empty" role="alert"><Icon name="warning" /><div>{error}</div><button type="button" className="btn btn-outline btn-sm" onClick={() => setReloadVersion((value) => value + 1)}>Coba lagi</button></div> : null}
          {!loading && !error && roster?.rows.length === 0 ? <div className="dt-empty"><Icon name="attendance" /><div>{noRowsMessage}</div></div> : null}
          {!loading && !error && roster && roster.rows.length > 0 ? (
            <>
              <div className="roster-scroll">
                <table className="roster">
                  <thead><tr>
                    <th className="name-col">Nama Karyawan</th>
                    {dates.map((date) => <th key={date.date} className={`${date.isPrevMonth ? 'prev-month ' : ''}${date.isMonthStart ? 'month-start' : ''}`.trim()} title={date.date}>{date.dayNum}</th>)}
                  </tr></thead>
                  <tbody>{roster.rows.map((row) => (
                    <tr key={row.employee.id}>
                      <td className="name-col">{row.employee.fullName}<div className="text-2" style={{ fontSize: 10, fontWeight: 400 }}>{row.employee.department}</div></td>
                      {dates.map((date, dayIndex) => {
                        const code = row.days[dayIndex] || '';
                        return (
                          <td
                            key={date.date}
                            className={`shift-cell ${rosterShiftClass(code)}${date.isPrevMonth ? ' prev-month' : ''}${date.isMonthStart ? ' month-start' : ''}`}
                            title={`${date.date}${code ? ` · ${code}` : ''}`}
                            role={canEdit ? 'button' : undefined}
                            tabIndex={canEdit ? 0 : undefined}
                            aria-label={canEdit ? `${row.employee.fullName}, ${date.date}: ${code || 'belum diatur'}, ubah shift` : undefined}
                            onClick={() => { if (canEdit) void openShiftPicker(row.employee.id, dayIndex, date.date); }}
                            onKeyDown={(event) => { if (canEdit && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); void openShiftPicker(row.employee.id, dayIndex, date.date); } }}
                          >{code}</td>
                        );
                      })}
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <div className="chip-row" style={{ marginTop: 'var(--sp-5)' }}>
                <span className="chip" style={{ background: 'var(--c-info-100)', color: 'var(--c-info)', border: 0 }}>M — Morning</span>
                <span className="chip" style={{ background: 'var(--c-secondary-100)', color: 'var(--c-secondary-600)', border: 0 }}>MD — Afternoon</span>
                <span className="chip" style={{ background: 'var(--c-primary-100)', color: 'var(--c-primary-600)', border: 0 }}>E — Evening</span>
                <span className="chip" style={{ background: 'var(--c-bg)', color: 'var(--c-disabled)', border: 0 }}>OFF — Libur</span>
              </div>
            </>
          ) : null}
        </div>
      </section>

      {toast ? <div className={`toast ${toast.kind} show`} role="status"><Icon name={toast.kind === 'success' ? 'success' : 'error'} /><span className="msg">{toast.message}</span></div> : null}

      {selectedCell ? (
        <div className="modal-backdrop show" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) closePicker(); }}>
          <section className="modal sm" role="dialog" aria-modal="true" aria-labelledby="shift-picker-title">
            <header className="modal-head"><h2 id="shift-picker-title">Ubah Shift</h2><button type="button" className="icon-btn" aria-label="Tutup" onClick={closePicker} disabled={saving}><Icon name="close" /></button></header>
            <div className="modal-body">
              <div className="text-2" style={{ fontSize: 12, marginBottom: 'var(--sp-4)' }}>{formatDate(selectedCell.date)}</div>
              {pickerLoading ? <div className="section-loader" role="status" aria-label="Memuat pilihan shift"><div className="spinner" /></div> : (
                <div className="chip-row">{shiftCodes.map((code) => (
                  <button key={code} type="button" className={`chip ${rosterShiftClass(code)}`} disabled={saving} onClick={() => void saveShift(code)}>{saving ? <span className="spinner" style={{ width: 12, height: 12 }} /> : code}</button>
                ))}</div>
              )}
            </div>
            <footer className="modal-foot"><button type="button" className="btn btn-outline" onClick={closePicker} disabled={saving}>Batal</button></footer>
          </section>
        </div>
      ) : null}
    </>
  );
}
