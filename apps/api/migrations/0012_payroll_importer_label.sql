-- =====================================================================
-- 0012_payroll_importer_label.sql
-- Area: payroll legacy display fidelity
-- Source: PayrollHistory.ImportedBy
-- =====================================================================

-- The legacy history table stores the importer's display label as a
-- snapshot. Keep it alongside the normalized user reference so historical
-- rows remain displayable even when no Users row can be linked.
ALTER TABLE payroll_runs ADD COLUMN imported_by_label TEXT;
