export interface AdministrationRpcClient {
  call<T>(fn: string, args?: readonly unknown[]): Promise<T>;
}

export interface AdministrationUser {
  username: string;
  fullName: string;
  role: string;
  department: string;
  employeeId: string;
  active: boolean;
}

export interface AdministrationDepartment {
  id: string;
  name: string;
  active: boolean;
}

export interface AdministrationPosition {
  id: string;
  name: string;
  department: string;
  active: boolean;
}

export interface AdministrationShift {
  code: string;
  name: string;
  start: string;
  end: string;
  active: boolean;
}

export interface AdministrationAnnouncement {
  id: string;
  title: string;
  bodyHtml: string;
  audience: string;
  status: string;
  expiresAt: string;
  createdAt: string;
  publishedAt: string;
  author: string;
}

function text(value: unknown): string {
  return String(value ?? '');
}

function bool(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

export function createAdministrationService(rpc: AdministrationRpcClient) {
  return {
    users: async (): Promise<AdministrationUser[]> => (await rpc.call<Record<string, unknown>[]>('listUsers')).map((row) => ({
      username: text(row.Username),
      fullName: text(row.FullName),
      role: text(row.Role),
      department: text(row.Department),
      employeeId: text(row.EmployeeID),
      active: bool(row.Active),
    })),
    departments: async (): Promise<AdministrationDepartment[]> => (await rpc.call<Record<string, unknown>[]>('listDepartments')).map((row) => ({
      id: text(row.DepartmentID),
      name: text(row.Name),
      active: bool(row.Active),
    })),
    positions: async (): Promise<AdministrationPosition[]> => (await rpc.call<Record<string, unknown>[]>('listPositions')).map((row) => ({
      id: text(row.PositionID),
      name: text(row.Name),
      department: text(row.Department),
      active: bool(row.Active),
    })),
    shifts: async (): Promise<AdministrationShift[]> => (await rpc.call<Record<string, unknown>[]>('listShifts')).map((row) => ({
      code: text(row.Code),
      name: text(row.Name),
      start: text(row.StartTime),
      end: text(row.EndTime),
      active: bool(row.Active),
    })),
    announcements: async (): Promise<AdministrationAnnouncement[]> => (await rpc.call<Record<string, unknown>[]>('listAdminAnnouncements')).map((row) => ({
      id: text(row.AnnouncementID),
      title: text(row.Title),
      bodyHtml: text(row.BodyHtml),
      audience: text(row.Audience),
      status: text(row.Status),
      expiresAt: text(row.ExpiresAt),
      createdAt: text(row.CreatedAt),
      publishedAt: text(row.PublishedAt),
      author: text(row.AuthorName || row.Author),
    })),
  };
}
