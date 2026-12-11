import test from 'node:test';
import assert from 'node:assert/strict';

import { toAnnouncementView } from '../src/features/announcements/announcementModel.ts';
import { createAnnouncementService } from '../src/services/announcementService.ts';

test('announcement view model formats audience, read state, body and date metadata', () => {
  const view = toAnnouncementView({
    AnnouncementID: 'ANN-1',
    Title: 'Libur bersama',
    BodyHtml: '<p>Informasi <strong>penting</strong></p>',
    Audience: '["Dapur", "Service"]',
    Read: false,
    PublishedAt: '2026-10-22T04:00:00.000Z',
    AuthorName: 'Admin',
    ExpiresAt: '2026-10-31',
  });

  assert.equal(view.id, 'ANN-1');
  assert.equal(view.title, 'Libur bersama');
  assert.equal(view.bodyHtml, '<p>Informasi <strong>penting</strong></p>');
  assert.equal(view.read, false);
  assert.equal(view.audienceLabel, 'Dapur, Service');
  assert.equal(view.author, 'Admin');
  assert.notEqual(view.publishedLabel, '—');
  assert.notEqual(view.expiresLabel, '—');
});

test('announcement view model tolerates malformed audience and missing optional fields', () => {
  const view = toAnnouncementView({ AnnouncementID: 'ANN-2', Audience: 'Front Desk', Read: 'false' });

  assert.equal(view.audienceLabel, 'Front Desk');
  assert.equal(view.read, false);
  assert.equal(view.title, 'Pengumuman');
  assert.equal(view.publishedLabel, '—');
  assert.equal(view.expiresLabel, '');
});

test('announcement service preserves the legacy RPC names and argument order', async () => {
  const calls = [];
  const rpc = {
    call: async (fn, args) => {
      calls.push({ fn, args });
      if (fn === 'listAnnouncements') return [{ AnnouncementID: 'ANN-1' }];
      if (fn === 'getUnreadAnnouncementCount') return { count: 2 };
      return true;
    },
  };
  const service = createAnnouncementService(rpc);

  assert.deepEqual(await service.list(), [{ AnnouncementID: 'ANN-1' }]);
  assert.equal(await service.markRead('ANN-1'), true);
  assert.deepEqual(await service.unreadCount(), { count: 2 });
  assert.deepEqual(calls, [
    { fn: 'listAnnouncements', args: undefined },
    { fn: 'markAnnouncementRead', args: ['ANN-1'] },
    { fn: 'getUnreadAnnouncementCount', args: undefined },
  ]);
});
