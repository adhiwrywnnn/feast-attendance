/** ===========================================================
 *  AnnouncementService — custom announcements (rich text, expiry, audience)
 *  Fase 1: Admin-only CRUD, audience ALL / per-department, expiry, in-app notifikasi
 *  =========================================================== */

function sanitizeRichHtml_(html) {
  var s = String(html || '');
  if (!s) return '';
  // strip script/iframe/style + event handlers
  s = s.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<iframe[^>]*>[\s\S]*?<\/iframe>/gi, '');
  s = s.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
  s = s.replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/javascript:/gi, '');
  // allowlist: p,b,strong,i,em,u,a,ul,ol,li,br
  // strip disallowed tags but keep inner text
  var allowed = { p:1, b:1, strong:1, i:1, em:1, u:1, a:1, ul:1, ol:1, li:1, br:1 };
  s = s.replace(/<\/?([a-z0-9]+)(\s[^>]*)?>/gi, function(m, tag, attrs) {
    var t = String(tag).toLowerCase();
    if (!allowed[t]) return '';
    if (t === 'a') {
      var href = '';
      if (attrs) {
        var hm = /href\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'`>]+))/i.exec(attrs);
        if (hm) href = hm[2] || hm[3] || hm[4] || '';
        href = String(href).trim();
        if (!/^https?:\/\//i.test(href)) href = '';
        if (href) return '<a href="' + href.replace(/"/g,'&quot;') + '" target="_blank" rel="noopener">';
        return '<a>';
      }
      return '<' + (m[1]==='/'?'/':'') + 'a>';
    }
    if (t === 'br') return '<br>';
    var closing = m.charAt(1) === '/';
    return closing ? '</' + t + '>' : '<' + t + '>';
  });
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

function stripHtmlForSnippet_(html, maxLen) {
  var s = String(html||'').replace(/<[^>]*>/g, ' ').replace(/\s+/g,' ').trim();
  if (s.length > maxLen) s = s.substring(0, maxLen).trim() + '…';
  return s;
}

function isAudienceMatch_(annAudience, userDept) {
  var aud = String(annAudience || 'ALL').trim();
  if (!aud || aud === 'ALL') return true;
  try {
    var arr = JSON.parse(aud);
    if (Array.isArray(arr)) return arr.indexOf(userDept) !== -1;
  } catch (e) {}
  return aud === userDept;
}

function normalizeAnnouncementRow_(r) {
  var out = {};
  Object.keys(r).forEach(function(k){ out[k]=r[k]; });
  if (out.CreatedAt) out.CreatedAt = toJsonSafe_(out.CreatedAt);
  if (out.PublishedAt) out.PublishedAt = toJsonSafe_(out.PublishedAt);
  if (out.ExpiresAt) out.ExpiresAt = fmtDateOnly(out.ExpiresAt) || out.ExpiresAt;
  return out;
}

function listAnnouncements(token) {
  var s = requireSession(token);
  var rows = cachedGetAll_(SHEET.ANNOUNCEMENTS);
  var now = new Date();
  var dept = s.department || '';
  var empId = s.employeeId || '';
  var filtered = rows.filter(function(r) {
    if (String(r.Status) !== 'Published') return false;
    if (r.ExpiresAt) {
      var exp = new Date(String(r.ExpiresAt) + 'T23:59:59');
      if (!isNaN(exp.getTime()) && exp.getTime() < now.getTime()) return false;
    }
    return isAudienceMatch_(r.Audience, dept);
  });
  filtered.sort(function(a,b){ return new Date(b.PublishedAt||b.CreatedAt) - new Date(a.PublishedAt||a.CreatedAt); });
  return filtered.map(function(r){
    var out = normalizeAnnouncementRow_(r);
    try { out.Read = empId ? isAnnouncementRead_(r.AnnouncementID, empId) : false; } catch(e){ out.Read = false; }
    return out;
  });
}

function listAdminAnnouncements(token) {
  requireRole(token, ['Administrator']);
  ensureHeaders_(SHEET.ANNOUNCEMENTS, SHEET_HEADERS.Announcements);
  var rows = getAll(SHEET.ANNOUNCEMENTS);
  rows.sort(function(a,b){ return new Date(b.CreatedAt||0) - new Date(a.CreatedAt||0); });
  return rows.map(normalizeAnnouncementRow_);
}

function createAnnouncement(token, payload) {
  var s = requireRole(token, ['Administrator']);
  payload = payload || {};
  var title = requireString_(payload.title, 'Judul', 200).trim();
  var bodyHtml = sanitizeRichHtml_(payload.bodyHtml || payload.body || '');
  if (!bodyHtml || bodyHtml.replace(/<[^>]*>/g,'').trim().length < 3) throw new Error('Isi pengumuman minimal 3 karakter.');
  if (bodyHtml.length > 8000) throw new Error('Isi terlalu panjang (maks 2000 kata).');
  var audience = String(payload.audience || 'ALL').trim();
  if (audience !== 'ALL') {
    try {
      var arr = JSON.parse(audience);
      if (!Array.isArray(arr) || !arr.length) throw new Error('Audience tidak valid');
      var depts = cachedGetAll_(SHEET.DEPARTMENTS).filter(function(d){return d.Active;}).map(function(d){return d.Name;});
      arr.forEach(function(d){ if (depts.indexOf(d)===-1) throw new Error('Departemen tidak valid: '+d); });
      audience = JSON.stringify(arr);
    } catch (e) {
      if (e.message && e.message.indexOf('Departemen')===0) throw e;
      if (audience !== 'ALL') throw new Error('Audience harus ALL atau JSON array departemen');
    }
  }
  var expiresAt = '';
  if (payload.expiresAt) {
    if (!isValidDateStr_(payload.expiresAt)) throw new Error('Tanggal kadaluarsa tidak valid');
    var expD = new Date(String(payload.expiresAt)+'T00:00:00');
    if (expD.getTime() < new Date(new Date().setHours(0,0,0,0)).getTime()) throw new Error('Tanggal kadaluarsa tidak boleh di masa lalu');
    expiresAt = fmtDateOnly(expD);
  }
  var status = String(payload.status || 'Draft');
  if (['Draft','Published'].indexOf(status)===-1) status='Draft';
  ensureHeaders_(SHEET.ANNOUNCEMENTS, SHEET_HEADERS.Announcements);
  var now = nowIso();
  var row = {
    AnnouncementID: genId('ANN'),
    Title: title,
    BodyHtml: bodyHtml,
    Author: s.username,
    AuthorName: s.fullName,
    Audience: audience,
    ExpiresAt: expiresAt,
    Status: status,
    CreatedAt: now,
    PublishedAt: status==='Published'? now : ''
  };
  appendRow(SHEET.ANNOUNCEMENTS, row);
  logAudit_(s, 'CREATE_ANNOUNCEMENT', row.AnnouncementID + ' ' + status);
  var pushRes = null;
  if (status === 'Published') {
    try { pushRes = notifyAnnouncement_(row); } catch(e) { pushRes = {ok:false, error:e.message}; }
    try { logAudit_(s, 'PUSH_ANNOUNCEMENT', row.AnnouncementID + ' push=' + JSON.stringify(pushRes).substring(0,400)); } catch(e) {}
  }
  var out = normalizeAnnouncementRow_(row);
  out._push = pushRes;
  return out;
}

function updateAnnouncement(token, id, patch) {
  var s = requireRole(token, ['Administrator']);
  var ann = findOneByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id);
  if (!ann) throw new Error('Pengumuman tidak ditemukan');
  if (String(ann.Status)==='Published' && !patch.status) throw new Error('Pengumuman sudah publish, gunakan Archive untuk mengubah');
  var upd = {};
  if (patch.title !== undefined) upd.Title = requireString_(patch.title, 'Judul', 200).trim();
  if (patch.bodyHtml !== undefined || patch.body !== undefined) {
    var b = sanitizeRichHtml_(patch.bodyHtml || patch.body || '');
    if (!b || b.replace(/<[^>]*>/g,'').trim().length < 3) throw new Error('Isi minimal 3 karakter');
    upd.BodyHtml = b;
  }
  if (patch.audience !== undefined) {
    var aud = String(patch.audience||'ALL').trim();
    if (aud !== 'ALL') {
      var arr2 = JSON.parse(aud);
      if (!Array.isArray(arr2) || !arr2.length) throw new Error('Audience tidak valid');
    }
    upd.Audience = aud;
  }
  if (patch.expiresAt !== undefined) {
    if (!patch.expiresAt) upd.ExpiresAt = '';
    else {
      if (!isValidDateStr_(patch.expiresAt)) throw new Error('Tanggal kadaluarsa tidak valid');
      upd.ExpiresAt = fmtDateOnly(patch.expiresAt);
    }
  }
  if (!updateRowByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id, upd)) throw new Error('Gagal update');
  logAudit_(s, 'UPDATE_ANNOUNCEMENT', id);
  return findOneByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id);
}

function publishAnnouncement(token, id) {
  var s = requireRole(token, ['Administrator']);
  var ann = findOneByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id);
  if (!ann) throw new Error('Pengumuman tidak ditemukan');
  if (String(ann.Status)==='Published') return { ok:true, already:true, push:{ok:false, reason:'already published'} };
  updateRowByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id, { Status:'Published', PublishedAt: nowIso() });
  var fresh = findOneByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id);
  logAudit_(s, 'PUBLISH_ANNOUNCEMENT', id);
  var pushRes = null;
  try { pushRes = notifyAnnouncement_(fresh); } catch(e) { pushRes = {ok:false, error:e.message}; }
  try { logAudit_(s, 'PUSH_ANNOUNCEMENT', id + ' push=' + JSON.stringify(pushRes).substring(0,400)); } catch(e) {}
  return { ok:true, push: pushRes };
}

function archiveAnnouncement(token, id) {
  var s = requireRole(token, ['Administrator']);
  var ann = findOneByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id);
  if (!ann) throw new Error('Pengumuman tidak ditemukan');
  updateRowByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id, { Status:'Archived' });
  logAudit_(s, 'ARCHIVE_ANNOUNCEMENT', id);
  return { ok:true };
}

function resendAnnouncementPush(token, id) {
  var s = requireRole(token, ['Administrator']);
  var ann = findOneByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id);
  if (!ann) throw new Error('Pengumuman tidak ditemukan');
  if (String(ann.Status) !== 'Published') throw new Error('Hanya yang sudah Published bisa kirim ulang push');
  var pushRes = null;
  try { pushRes = notifyAnnouncement_(ann); } catch(e) { pushRes = {ok:false, error:e.message}; }
  logAudit_(s, 'RESEND_ANNOUNCEMENT_PUSH', id + ' push=' + JSON.stringify(pushRes).substring(0,400));
  return { ok:true, push: pushRes };
}

function deleteAnnouncement(token, id) {
  var s = requireRole(token, ['Administrator']);
  var n = deleteRowByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id);
  if (!n) throw new Error('Pengumuman tidak ditemukan');
  logAudit_(s, 'DELETE_ANNOUNCEMENT', id);
  return { ok:true };
}

function getAnnouncement(token, id) {
  var s = requireSession(token);
  var ann = findOneByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id);
  if (!ann) throw new Error('Pengumuman tidak ditemukan');
  if (String(ann.Status)!=='Published' && s.role!=='Administrator') throw new Error('Pengumuman belum publish');
  if (!isAudienceMatch_(ann.Audience, s.department) && s.role!=='Administrator') throw new Error('Tidak ada akses');
  return normalizeAnnouncementRow_(ann);
}

function isAnnouncementRead_(annId, empId) {
  if (!annId || !empId) return false;
  return readRowsByField_(SHEET.ANNOUNCEMENT_READS, 'AnnouncementID', annId).some(function(r){ return String(r.EmployeeID)===String(empId); });
}

function markAnnouncementRead(token, id) {
  var s = requireSession(token);
  if (!s.employeeId) return { ok:true, already:true };
  var ann = findOneByField(SHEET.ANNOUNCEMENTS, 'AnnouncementID', id);
  if (!ann) throw new Error('Pengumuman tidak ditemukan');
  if (String(ann.Status)!=='Published') throw new Error('Pengumuman belum publish');
  if (!isAudienceMatch_(ann.Audience, s.department)) throw new Error('Tidak ada akses');
  if (isAnnouncementRead_(id, s.employeeId)) return { ok:true, already:true };
  ensureHeaders_(SHEET.ANNOUNCEMENT_READS, SHEET_HEADERS.AnnouncementReads);
  appendRow(SHEET.ANNOUNCEMENT_READS, { ReadID: genId('RD'), AnnouncementID: id, EmployeeID: s.employeeId, ReadAt: nowIso() });
  return { ok:true };
}

function getUnreadAnnouncementCount(token) {
  var s = requireSession(token);
  if (!s.employeeId) return { count: 0 };
  var rows = cachedGetAll_(SHEET.ANNOUNCEMENTS);
  var now = new Date();
  var dept = s.department || '';
  var unread = 0;
  rows.forEach(function(r){
    if (String(r.Status)!=='Published') return;
    if (r.ExpiresAt) { var exp=new Date(String(r.ExpiresAt)+'T23:59:59'); if(!isNaN(exp.getTime()) && exp.getTime() < now.getTime()) return; }
    if (!isAudienceMatch_(r.Audience, dept)) return;
    if (isAnnouncementRead_(r.AnnouncementID, s.employeeId)) return;
    unread++;
  });
  return { count: unread };
}

function notifyAnnouncement_(ann) {
  var subs = [];
  try { subs = pushSubsForAnnouncementAudience_(ann.Audience); } catch(e) { subs = []; }
  var snippet = stripHtmlForSnippet_(ann.BodyHtml, 120);
  var res = null;
  try { res = notify_(subs, ann.Title, snippet, 'announcement', {tag:'ann-'+ann.AnnouncementID}); } catch(e) { res = {ok:false, error:e.message}; }
  if (!res) res = {ok:false, reason:'no result'};
  res.targetCount = subs.length;
  try {
    var parsed = res && res.body ? JSON.parse(res.body) : null;
    if (parsed && parsed.total !== undefined) res.total = parsed.total;
    if (parsed && parsed.sent !== undefined) res.sent = parsed.sent;
  } catch(e) {}
  return res;
}
