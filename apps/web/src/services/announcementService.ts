import type { AnnouncementRecord } from '../features/announcements/announcementModel';

export interface AnnouncementRpcClient {
  call<T>(fn: string, args?: readonly unknown[]): Promise<T>;
}

export function createAnnouncementService(rpc: AnnouncementRpcClient) {
  return {
    list: () => rpc.call<AnnouncementRecord[]>('listAnnouncements'),
    markRead: (announcementId: string) => rpc.call('markAnnouncementRead', [announcementId]),
    unreadCount: () => rpc.call<{ count?: number }>('getUnreadAnnouncementCount'),
  };
}
