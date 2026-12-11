import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import type { AuthProfile } from '../auth/authModel';
import { attendanceStatusLabel, haversineMeters, isInsideAttendanceRadius, toAttendanceView, type AttendanceView, type EmployeeRecord, type LocationConfig } from './attendanceModel';
import { processSelfieImage, readImageFile, type SelfieCoordinates } from './selfieImage';
import { createAttendanceService } from '../../services/attendanceService';
import type { RpcClient } from '../../services/rpcClient';
import { Icon } from '../../shared/Icon';

interface AttendancePageProps {
  profile: AuthProfile;
  rpcClient: RpcClient;
}

type ActionMode = 'in' | 'out';
type ToastKind = 'success' | 'warning' | 'error';
type AttendanceColumn = 'employee' | 'department' | 'date' | 'shift' | 'checkIn' | 'checkOut' | 'status' | 'gps';

interface SelfieState {
  rawDataUri: string;
  previewDataUri: string;
}

interface ToastState {
  kind: ToastKind;
  message: string;
}

const DEFAULT_LOCATION: LocationConfig = { officeLat: -8.8305, officeLng: 115.0870, radiusM: 100 };
const PAGE_SIZE = 8;
const REVERSE_GEOCODE_ENABLED = import.meta.env.VITE_API_BACKEND === 'worker';

function businessDateLabel(date: Date): string {
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Makassar',
  }).format(date);
}

function formatClock(date: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Makassar', hourCycle: 'h23',
  }).format(date);
}

function formatAttendanceDate(value: string): string {
  if (!value) return '—';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00+08:00`) : new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Makassar',
  }).format(date);
}

function statusBadge(row: AttendanceView) {
  const className = row.status === 'On Time' ? 'badge-success'
    : row.status === 'Late' || row.status === 'Early Leave' ? 'badge-warning'
      : row.status === 'Incomplete' ? 'badge-danger' : 'badge-neutral';
  return <span className={`badge ${className}`}>{attendanceStatusLabel(row)}</span>;
}

function LoadingRows({ columns }: { columns: number }) {
  return <tr className="dt-loading"><td colSpan={columns}><div className="section-loader" role="status" aria-label="Memuat riwayat"><div className="spinner" /></div></td></tr>;
}

export function AttendancePage({ profile, rpcClient }: AttendancePageProps) {
  const isEmployee = profile.role === 'Employee';
  const service = useMemo(() => createAttendanceService(rpcClient), [rpcClient]);
  const [locationConfig, setLocationConfig] = useState<LocationConfig | null>(null);
  const [coordinates, setCoordinates] = useState<SelfieCoordinates | null>(null);
  const [locationLabel, setLocationLabel] = useState('Feast Uluwatu');
  const [gpsError, setGpsError] = useState('');
  const [clock, setClock] = useState(() => new Date());
  const [history, setHistory] = useState<AttendanceView[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<{ key: AttendanceColumn; direction: 1 | -1 }>({ key: 'date', direction: -1 });
  const [actionMode, setActionMode] = useState<ActionMode | null>(null);
  const [note, setNote] = useState('');
  const [selfie, setSelfie] = useState<SelfieState | null>(null);
  const [photoProcessing, setPhotoProcessing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [photoModal, setPhotoModal] = useState<{
    attendanceId: string;
    loading: boolean;
    data?: { checkIn?: string; checkOut?: string; checkInNote?: string; checkOutNote?: string };
    error?: string;
  } | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const selfieInput = useRef<HTMLInputElement>(null);
  const gpsReady = useRef(false);
  const lastReverseGeocode = useRef<SelfieCoordinates | null>(null);

  const distance = coordinates && locationConfig
    ? haversineMeters(coordinates.lat, coordinates.lng, locationConfig.officeLat, locationConfig.officeLng)
    : null;
  const insideArea = Boolean(coordinates && locationConfig
    && isInsideAttendanceRadius(coordinates.lat, coordinates.lng, locationConfig.officeLat, locationConfig.officeLng, locationConfig.radiusM));

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const rows = await (isEmployee ? service.myHistory() : service.teamHistory());
      let employees: EmployeeRecord[] = [];
      if (!isEmployee) {
        try { employees = await service.employees(); } catch { /* show employee IDs when name lookup is unavailable */ }
      }
      const employeeIndex = Object.fromEntries(employees.map((employee) => [String(employee.EmployeeID || ''), employee]));
      setHistory((rows || []).map((row) => toAttendanceView(row, employeeIndex)));
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : 'Gagal memuat riwayat kehadiran.');
    } finally {
      setHistoryLoading(false);
    }
  }, [isEmployee, service]);

  useEffect(() => {
    let active = true;
    let watchId: number | null = null;
    const slowGpsTimer = window.setTimeout(() => {
      if (active && !gpsReady.current) setGpsError('GPS lambat terdeteksi. Coba refresh halaman.');
    }, 15_000);

    service.locationConfig()
      .then((config) => {
        if (!active) return;
        const normalized = {
          officeLat: Number(config?.officeLat),
          officeLng: Number(config?.officeLng),
          radiusM: Number(config?.radiusM),
        };
        setLocationConfig(Object.values(normalized).every(Number.isFinite) ? normalized : DEFAULT_LOCATION);
      })
      .catch(() => { if (active) setLocationConfig(DEFAULT_LOCATION); });

    if (!navigator.geolocation) {
      setGpsError('Geolocation tidak didukung browser ini.');
    } else {
      watchId = navigator.geolocation.watchPosition(
        (position) => {
          if (!active) return;
          gpsReady.current = true;
          setCoordinates({ lat: position.coords.latitude, lng: position.coords.longitude });
          setGpsError('');
        },
        () => { if (active) setGpsError('Gagal mendapatkan lokasi. Periksa izin lokasi pada browser.'); },
        { enableHighAccuracy: true, timeout: 10_000 },
      );
    }

    return () => {
      active = false;
      window.clearTimeout(slowGpsTimer);
      if (watchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(watchId);
    };
  // `coordinates` is intentionally read only for the timeout callback; changing GPS must not restart the watch.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service]);

  useEffect(() => {
    if (!REVERSE_GEOCODE_ENABLED || !coordinates || !locationConfig) return undefined;
    const currentDistance = haversineMeters(
      coordinates.lat, coordinates.lng, locationConfig.officeLat, locationConfig.officeLng,
    );
    if (currentDistance <= locationConfig.radiusM) {
      lastReverseGeocode.current = null;
      setLocationLabel('Feast Uluwatu');
      return undefined;
    }
    const previous = lastReverseGeocode.current;
    if (previous && haversineMeters(coordinates.lat, coordinates.lng, previous.lat, previous.lng) <= 200) {
      return undefined;
    }
    lastReverseGeocode.current = coordinates;
    let active = true;
    setLocationLabel('Mendeteksi lokasi...');
    service.reverseGeocode(coordinates.lat, coordinates.lng)
      .then((result) => {
        if (active) setLocationLabel(result?.available && result.label ? result.label : 'Luar Area');
      })
      .catch(() => { if (active) setLocationLabel('Luar Area'); });
    return () => { active = false; };
  }, [coordinates, locationConfig, service]);

  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => { void loadHistory(); }, [loadHistory]);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = window.setTimeout(() => setToast(null), 10_000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!actionMode && !photoModal) return undefined;
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        setActionMode(null);
        setPhotoModal(null);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [actionMode, photoModal]);

  const columns: Array<{ key: AttendanceColumn; label: string; sortable?: boolean }> = isEmployee
    ? [
        { key: 'date', label: 'Tanggal', sortable: true },
        { key: 'shift', label: 'Shift' },
        { key: 'checkIn', label: 'Clock In' },
        { key: 'checkOut', label: 'Clock Out' },
        { key: 'status', label: 'Status' },
        { key: 'gps', label: 'GPS' },
      ]
    : [
        { key: 'employee', label: 'Karyawan', sortable: true },
        { key: 'department', label: 'Departemen', sortable: true },
        { key: 'date', label: 'Tanggal', sortable: true },
        { key: 'shift', label: 'Shift' },
        { key: 'checkIn', label: 'Clock In' },
        { key: 'checkOut', label: 'Clock Out' },
        { key: 'status', label: 'Status' },
        { key: 'gps', label: 'GPS' },
      ];

  const filteredRows = useMemo(() => {
    const search = query.trim().toLowerCase();
    const filtered = history.filter((row) => !search || (isEmployee ? [row.shift, row.status] : [row.employee, row.department, row.status])
      .some((value) => value.toLowerCase().includes(search)));
    return filtered.slice().sort((left, right) => {
      const comparison = String(left[sort.key]).localeCompare(String(right[sort.key]), undefined, { numeric: true });
      return comparison * sort.direction;
    });
  }, [history, isEmployee, query, sort]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageRows = filteredRows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  function toggleSort(key: AttendanceColumn) {
    setSort((current) => current.key === key
      ? { key, direction: current.direction === 1 ? -1 : 1 }
      : { key, direction: 1 });
    setPage(1);
  }

  function openAction(mode: ActionMode) {
    setActionMode(mode);
    setNote('');
    setSelfie(null);
  }

  async function captureSelfie(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    if (!coordinates) {
      setToast({ kind: 'error', message: 'Lokasi belum tersedia. Ambil foto ulang setelah GPS siap.' });
      return;
    }
    setPhotoProcessing(true);
    try {
      const rawDataUri = await readImageFile(file);
      const previewDataUri = await processSelfieImage(rawDataUri, profile, coordinates);
      setSelfie({ rawDataUri, previewDataUri });
    } catch (error) {
      setToast({ kind: 'error', message: error instanceof Error ? error.message : 'Gagal memproses foto.' });
    } finally {
      setPhotoProcessing(false);
      input.value = '';
    }
  }

  async function submitAttendance() {
    if (!actionMode || !coordinates || !insideArea) return;
    if (!selfie) {
      setToast({ kind: 'error', message: 'Selfie wajib diambil sebelum submit.' });
      return;
    }
    setSubmitting(true);
    try {
      const stamp = await processSelfieImage(selfie.rawDataUri, profile, coordinates);
      const result = actionMode === 'in'
        ? await service.checkIn(coordinates.lat, coordinates.lng, note.trim())
        : await service.checkOut(coordinates.lat, coordinates.lng, stamp, note.trim());
      const action = actionMode === 'in' ? 'Clock-in' : 'Clock-out';
      const metric = actionMode === 'in' ? Number(result.lateMin || 0) : Number(result.earlyMin || 0);
      const metricText = metric > 0 ? ` · ${actionMode === 'in' ? 'telat' : 'pulang awal'} ${metric} menit` : '';
      setActionMode(null);
      if (result.photoSkipped) {
        setToast({ kind: 'warning', message: `${action} tercatat, tapi foto tidak tersimpan: ${(result.photoError || 'coba ulangi').toLowerCase()}.` });
      } else {
        setToast({ kind: 'success', message: `${action} berhasil pukul ${result.time}${metricText}` });
      }

      if (actionMode === 'in' && result.attendanceId && result.photoQueued) {
        void processSelfieImage(selfie.rawDataUri, profile, coordinates, result.attendanceId)
          .then((photoDataUri) => service.uploadCheckInSelfie(result.attendanceId as string, photoDataUri))
          .catch(() => {});
      } else if (actionMode === 'out' && result.attendanceId && result.photoId) {
        void processSelfieImage(selfie.rawDataUri, profile, coordinates, result.photoId)
          .then((photoDataUri) => service.updatePhoto(result.attendanceId as string, photoDataUri, 'out'))
          .catch(() => {});
      }
      void loadHistory();
    } catch (error) {
      setToast({ kind: 'error', message: error instanceof Error ? error.message : 'Gagal mencatat kehadiran.' });
    } finally {
      setSubmitting(false);
    }
  }

  async function openPhoto(attendanceId: string) {
    setPhotoModal({ attendanceId, loading: true });
    try {
      const data = await service.getPhoto(attendanceId);
      setPhotoModal((current) => current?.attendanceId === attendanceId ? { attendanceId, loading: false, data } : current);
    } catch (error) {
      setPhotoModal((current) => current?.attendanceId === attendanceId
        ? { attendanceId, loading: false, error: error instanceof Error ? error.message : 'Gagal memuat foto.' }
        : current);
    }
  }

  const locationStatus = gpsError
    ? { className: 'status bad', icon: 'error' as const, label: gpsError }
    : !coordinates
      ? { className: 'status', icon: 'info' as const, label: 'Mendapatkan lokasi...' }
      : !locationConfig
        ? { className: 'status', icon: 'info' as const, label: 'Menyiapkan lokasi...' }
        : insideArea
          ? { className: 'status ok', icon: 'success' as const, label: 'Lokasi diperoleh' }
          : { className: 'status bad', icon: 'error' as const, label: 'Di luar area Feast — clock in/out dinonaktifkan' };

  return (
    <>
      <div className="page-head"><div><h1>Attendance</h1><div className="sub">Rekam kehadiran berbasis GPS</div></div></div>

      <div className="grid grid-2" style={{ marginBottom: 'var(--sp-7)', alignItems: 'stretch' }}>
        <section className="card gps-panel" aria-label="Status lokasi kehadiran">
          <div className="radar"><div className="pulse" /><div className="ring" /><div className="ring" /><div className="ring" /><div className="core"><Icon name="gps" /></div></div>
          <div className="gps-info">
            <div className={locationStatus.className}><Icon name={locationStatus.icon} />{locationStatus.label}</div>
            <div className="text-2" style={{ fontSize: 14, fontWeight: 600, marginBottom: 'var(--sp-2)' }}>
              {coordinates && locationConfig && !insideArea ? locationLabel : 'Feast Uluwatu'}
            </div>
            <div className="text-2 mono" style={{ fontSize: 11, marginBottom: 'var(--sp-3)' }}>
              Lat: {coordinates ? coordinates.lat.toFixed(5) : '--'} · Lng: {coordinates ? coordinates.lng.toFixed(5) : '--'} · {distance === null ? '--' : `${Math.round(distance)}m`}
            </div>
            <div className="clock-display mono">{formatClock(clock)}</div>
            <div className="text-2" style={{ fontSize: 12 }}>{businessDateLabel(clock)}</div>
          </div>
        </section>

        <section className="card card-pad" style={{ display: 'flex', flexDirection: 'column' }}>
          <h3 style={{ marginBottom: 'var(--sp-4)' }}>Aksi Kehadiran</h3>
          <div style={{ display: 'flex', gap: 'var(--sp-3)', marginTop: 'auto' }}>
            <button type="button" className="btn btn-primary btn-block" disabled={!insideArea || submitting} onClick={() => openAction('in')}>
              <Icon name="checkin" /><span>Clock In</span>
            </button>
            <button type="button" className="btn btn-outline btn-block" disabled={!insideArea || submitting} onClick={() => openAction('out')}>
              <Icon name="checkout" /><span>Clock Out</span>
            </button>
          </div>
        </section>
      </div>

      <section className="card">
        <div className="card-head"><h3><Icon name="attendance" />Riwayat Kehadiran {isEmployee ? 'Saya' : 'Tim'}</h3></div>
        <div className="dt-toolbar">
          <div className="input-icon-wrap search"><Icon name="search" /><input
            className="input"
            aria-label="Cari riwayat kehadiran"
            placeholder="Cari karyawan / departemen..."
            value={query}
            onChange={(event) => { setQuery(event.target.value); setPage(1); }}
          /></div>
          <div className="spacer" />
        </div>
        {historyError ? <div className="card-body text-2" role="alert">{historyError}</div> : null}
        <div className="dt-wrap">
          <table className="dt">
            <thead><tr>
              {columns.map((column) => (
                <th key={column.key} className={column.sortable ? 'sortable' : undefined} aria-sort={sort.key === column.key ? (sort.direction === 1 ? 'ascending' : 'descending') : undefined}>
                  {column.sortable ? <button type="button" onClick={() => toggleSort(column.key)}>{column.label}<span className="sort-ind">{sort.key === column.key ? (sort.direction === 1 ? '↑' : '↓') : '↕'}</span></button> : column.label}
                </th>
              ))}
              <th>Foto</th>
            </tr></thead>
            <tbody>
              {historyLoading ? <LoadingRows columns={columns.length + 1} /> : pageRows.length === 0 ? (
                <tr><td colSpan={columns.length + 1}><div className="dt-empty"><Icon name="search" /><div>{query ? 'Tidak ada data ditemukan.' : 'Belum ada riwayat kehadiran.'}</div></div></td></tr>
              ) : pageRows.map((row) => (
                <tr key={row.id || `${row.employeeId}-${row.date}`}>
                  {!isEmployee ? <><td>{row.employee}</td><td>{row.department || '—'}</td></> : null}
                  <td>{formatAttendanceDate(row.date)}</td>
                  <td>{row.shift || '—'}</td>
                  <td>{row.checkIn || '—'}</td>
                  <td>{row.checkOut || '—'}</td>
                  <td>{statusBadge(row)}</td>
                  <td>{!row.checkIn ? <span className="text-2">—</span> : <span className={`badge ${row.gps === 'Valid' ? 'badge-success' : 'badge-danger'}`}>{row.gps}</span>}</td>
                  <td>{row.checkInPhoto || row.checkOutPhoto ? (
                    <button type="button" className="btn btn-ghost btn-icon" title="Lihat Foto" aria-label={`Lihat foto absensi ${row.employee} ${row.date}`} onClick={() => void openPhoto(row.id)}><Icon name="camera" /></button>
                  ) : <span className="text-2">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="dt-footer">
          <span>{filteredRows.length} data ditemukan{query.trim() ? ` untuk “${query.trim()}”` : ''}</span>
          <div className="pagination">
            <button type="button" className="page-btn" aria-label="Halaman sebelumnya" disabled={currentPage <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>‹</button>
            <span className="text-2" style={{ fontSize: 12 }}>Halaman {currentPage} dari {totalPages}</span>
            <button type="button" className="page-btn" aria-label="Halaman berikutnya" disabled={currentPage >= totalPages} onClick={() => setPage((value) => Math.min(totalPages, value + 1))}>›</button>
          </div>
        </div>
      </section>

      {toast ? <div id="toast-root" aria-live="polite"><div className={`toast ${toast.kind}`} role={toast.kind === 'error' ? 'alert' : 'status'}>
        <Icon name={toast.kind === 'success' ? 'success' : toast.kind === 'warning' ? 'warning' : 'error'} />
        <div className="msg">{toast.message}</div>
        <button type="button" className="close" aria-label="Tutup notifikasi" onClick={() => setToast(null)}><Icon name="close" /></button>
      </div></div> : null}

      {actionMode ? (
        <div className="modal-backdrop show" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !submitting) setActionMode(null); }}>
          <section className="modal md" role="dialog" aria-modal="true" aria-labelledby="attendance-dialog-title">
            <header className="modal-head">
              <h2 id="attendance-dialog-title">Konfirmasi Clock {actionMode === 'in' ? 'In' : 'Out'}</h2>
              <button type="button" className="icon-btn" aria-label="Tutup" disabled={submitting} onClick={() => setActionMode(null)}><Icon name="close" /></button>
            </header>
            <div className="modal-body">
              <div className="text-2" style={{ fontSize: 12, marginBottom: 'var(--sp-4)' }}>Ambil selfie sebagai bukti kehadiran. Lokasi &amp; radius diverifikasi saat submit.</div>
              <input ref={selfieInput} type="file" accept="image/*" capture="user" hidden onChange={(event) => void captureSelfie(event)} />
              <div className="selfie-preview" style={{ height: 200 }}>
                {selfie ? <img src={selfie.previewDataUri} alt="Pratinjau selfie kehadiran" /> : <><Icon name="camera" /><span className="text-2">Belum ada foto</span></>}
              </div>
              <button type="button" className="btn btn-outline btn-block" style={{ marginTop: 'var(--sp-3)' }} disabled={photoProcessing || submitting} onClick={() => selfieInput.current?.click()}>
                {photoProcessing ? <><div className="spinner" /><span>Memproses foto...</span></> : <><Icon name="camera" /><span>Ambil Foto</span></>}
              </button>
              <div className="text-2" style={{ fontSize: 11, marginTop: 'var(--sp-2)' }}>
                {selfie ? `Selfie siap · diambil ${formatClock(clock)}` : 'Selfie wajib diambil sebelum submit.'}
              </div>
              <div className="field" style={{ marginTop: 'var(--sp-4)' }}>
                <label htmlFor="attendance-note">Keterangan (opsional)</label>
                <textarea id="attendance-note" className="input" rows={3} maxLength={500} placeholder="Catatan untuk absensi ini..." value={note} onChange={(event) => setNote(event.target.value)} />
              </div>
            </div>
            <footer className="modal-foot">
              <button type="button" className="btn btn-outline" disabled={submitting} onClick={() => setActionMode(null)}>Batal</button>
              <button type="button" className="btn btn-primary" disabled={!selfie || photoProcessing || submitting || !insideArea} onClick={() => void submitAttendance()}>
                {submitting ? <><div className="spinner" /><span>Mengirim...</span></> : `Submit Clock ${actionMode === 'in' ? 'In' : 'Out'}`}
              </button>
            </footer>
          </section>
        </div>
      ) : null}

      {photoModal ? (
        <div className="modal-backdrop show" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setPhotoModal(null); }}>
          <section className="modal lg" role="dialog" aria-modal="true" aria-labelledby="attendance-photo-title">
            <header className="modal-head"><h2 id="attendance-photo-title">Foto Absensi</h2><button type="button" className="icon-btn" aria-label="Tutup" onClick={() => setPhotoModal(null)}><Icon name="close" /></button></header>
            <div className="modal-body">
              {photoModal.loading ? <div className="section-loader" role="status" aria-label="Memuat foto"><div className="spinner" /></div> : null}
              {photoModal.error ? <div className="text-2" role="alert">{photoModal.error}</div> : null}
              {photoModal.data && !photoModal.loading ? (
                <div className="grid grid-2" style={{ gap: 'var(--sp-4)' }}>
                  {([
                    ['Clock In', photoModal.data.checkIn, photoModal.data.checkInNote],
                    ['Clock Out', photoModal.data.checkOut, photoModal.data.checkOutNote],
                  ] as const).map(([label, src, photoNote]) => (
                    <div key={label}>
                      <div className="text-2" style={{ fontSize: 11, marginBottom: 'var(--sp-2)' }}>{label}</div>
                      {src ? <img src={src} alt={`Foto ${label}`} style={{ width: '100%', maxHeight: '60vh', objectFit: 'contain', borderRadius: 'var(--radius-md)', display: 'block', boxShadow: 'var(--shadow-md)' }} /> : <div className="text-2">Tidak ada foto</div>}
                      {photoNote ? <div className="text-2" style={{ fontSize: 11, marginTop: 'var(--sp-2)' }}><strong>Keterangan:</strong> {photoNote}</div> : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
            <footer className="modal-foot"><button type="button" className="btn btn-outline" onClick={() => setPhotoModal(null)}>Tutup</button></footer>
          </section>
        </div>
      ) : null}
    </>
  );
}
