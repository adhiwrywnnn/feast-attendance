import { useEffect, useMemo, useState } from 'react';
import type { AuthProfile } from '../auth/authModel';
import type { RpcClient } from '../../services/rpcClient';
import { createPayrollReadService } from '../../services/payrollService';
import { formatPayrollCurrency, toPayrollHistoryView, toPayslipView, type PayrollHistoryView, type PayslipView } from './payrollModel';
import { Icon } from '../../shared/Icon';

interface PayrollPageProps {
  profile: AuthProfile;
  rpcClient: RpcClient;
}

type Tab = 'history' | 'payslip';

function statusClass(status: string): string {
  return status === 'Published' ? 'badge-success' : 'badge-warning';
}

export function PayrollPage({ profile, rpcClient }: PayrollPageProps) {
  const service = useMemo(() => createPayrollReadService(rpcClient), [rpcClient]);
  const canSeeHistory = profile.role === 'Administrator' || profile.role === 'Payroll';
  const [tab, setTab] = useState<Tab>(canSeeHistory ? 'history' : 'payslip');
  const [history, setHistory] = useState<PayrollHistoryView[]>([]);
  const [payslips, setPayslips] = useState<PayslipView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadVersion, setReloadVersion] = useState(0);
  const visibleTab = canSeeHistory ? tab : 'payslip';

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    const request = visibleTab === 'history' ? service.history() : service.myPayslips();
    request
      .then((rows) => {
        if (!active) return;
        if (visibleTab === 'history') setHistory((rows || []).map(toPayrollHistoryView));
        else setPayslips((rows || []).map(toPayslipView));
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Gagal memuat data payroll.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [service, visibleTab, reloadVersion]);

  const rows: Array<PayrollHistoryView | PayslipView> = visibleTab === 'history' ? history : payslips;

  return (
    <>
      <div className="page-head">
        <div><h1>Payroll</h1><div className="sub">Import payroll, publikasi payslip digital</div></div>
      </div>
      {canSeeHistory ? <div className="tabs" role="tablist" aria-label="Data payroll">
        <button type="button" role="tab" aria-selected={visibleTab === 'history'} className={`tab${visibleTab === 'history' ? ' active' : ''}`} onClick={() => setTab('history')} style={{ border: 0, background: 'transparent' }}>Payroll History</button>
        <button type="button" role="tab" aria-selected={visibleTab === 'payslip'} className={`tab${visibleTab === 'payslip' ? ' active' : ''}`} onClick={() => setTab('payslip')} style={{ border: 0, background: 'transparent' }}>My Payslip</button>
      </div> : null}
      <section className="card" aria-label={visibleTab === 'history' ? 'Riwayat payroll' : 'Payslip saya'}>
        {loading ? <div className="section-loader" role="status" aria-label="Memuat payroll"><div className="spinner" /></div> : null}
        {!loading && error ? <div className="card-body" role="alert"><div className="dt-empty"><Icon name="warning" /><div>{error}</div><button type="button" className="btn btn-outline btn-sm" onClick={() => setReloadVersion((value) => value + 1)}>Coba lagi</button></div></div> : null}
        {!loading && !error && rows.length === 0 ? <div className="dt-empty"><Icon name="payroll" /><div>{visibleTab === 'history' ? 'Belum ada riwayat payroll.' : 'Belum ada payslip.'}</div></div> : null}
        {!loading && !error && rows.length > 0 ? <div className="dt-wrap"><table className="dt">
          {visibleTab === 'history' ? <>
            <thead><tr><th>Periode</th><th>Jumlah Karyawan</th><th>Total</th><th>Diimpor Oleh</th><th>Status</th></tr></thead>
            <tbody>{(rows as PayrollHistoryView[]).map((row) => <tr key={row.id}>
              <td>{row.period || '—'}</td><td>{row.employees}</td><td>{formatPayrollCurrency(row.totalAmount)}</td><td>{row.importedBy || '—'}</td>
              <td><span className={`badge ${statusClass(row.status)}`}>{row.status || '—'}</span></td>
            </tr>)}</tbody>
          </> : <>
            <thead><tr><th>Periode</th><th>Gross</th><th>Potongan</th><th>Take Home Pay</th><th>Status</th></tr></thead>
            <tbody>{(rows as PayslipView[]).map((row) => <tr key={row.id}>
              <td>{row.period || '—'}</td><td>{formatPayrollCurrency(row.gross)}</td><td>{formatPayrollCurrency(row.deductions)}</td>
              <td><strong>{formatPayrollCurrency(row.net)}</strong></td><td><span className={`badge ${statusClass(row.status)}`}>{row.status || '—'}</span></td>
            </tr>)}</tbody>
          </>}
        </table></div> : null}
        {!loading && !error && rows.length > 0 && visibleTab === 'payslip' ? <div className="card-body text-2" style={{ fontSize: 12 }}>Pratinjau dan unduh PDF slip gaji belum tersedia pada backend migrasi lokal.</div> : null}
      </section>
    </>
  );
}
