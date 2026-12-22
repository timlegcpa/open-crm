import { Printer } from 'lucide-react';
import { lazyNamed } from '@/features/lazy';
import type { FeatureManifest } from '@/features/types';

const FaxesPage = lazyNamed(() => import('./pages'), 'FaxesPage');
const WaitingFaxBadge = lazyNamed(() => import('./badges'), 'WaitingFaxBadge');
const WaitingFaxCount = lazyNamed(() => import('./badges'), 'WaitingFaxCount');

export const manifest: FeatureManifest = {
  id: 'fax',
  ownerNav: [{ label: 'Faxes', icon: Printer, path: '/faxes', order: 60, section: 'workflow', badge: WaitingFaxBadge }],
  ownerRoutes: [{ path: 'faxes', element: <FaxesPage /> }],
  shellCounts: [{ key: 'faxes-to-file', label: 'Faxes to file', path: '/faxes', order: 40, kind: 'waiting', Count: WaitingFaxCount }],
};
