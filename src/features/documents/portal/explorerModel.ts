import { childPath } from '../lib/folderPath';
import type { FolderPathRow, Section } from '../types';
import type { UploadItem } from './types';

/**
 * The explorer's pure rules: where the client is, the folder tree, how the space is shared
 * out and what the upload panel says. No React.
 */

/** 'shared' is another contact's documents: one flat list, no folders. */
export type DocsGroup = Section | 'shared';
/** Where the explorer is open. No group is the top, which lists the groups. */
export type DocsLocation = { group: null } | { group: DocsGroup; path: string };

export const GROUP_LABELS: Record<DocsGroup, string> = {
  owner: 'Shared with you',
  client: 'Your uploads',
  shared: 'Shared from another account',
};

export const HOME: DocsLocation = { group: null };

export const pathParts = (path: string): string[] => path.split('/').filter(Boolean);

/** What the open place is called. */
export function placeName(loc: DocsLocation): string {
  if (loc.group === null) return 'All documents';
  const parts = pathParts(loc.path);
  return parts[parts.length - 1] ?? GROUP_LABELS[loc.group];
}

/** Every place from the top down to `loc`, `loc` last. */
export function trail(loc: DocsLocation): DocsLocation[] {
  if (loc.group === null) return [HOME];
  const { group } = loc;
  const parts = pathParts(loc.path);
  return [HOME, { group, path: '/' }, ...parts.map((_, i) => ({ group, path: `/${parts.slice(0, i + 1).join('/')}/` }))];
}

export function sameLocation(a: DocsLocation, b: DocsLocation): boolean {
  if (a.group === null || b.group === null) return a.group === b.group;
  return a.group === b.group && a.path === b.path;
}

export interface FolderNode {
  id: string;
  name: string;
  path: string;
  children: FolderNode[];
}

/**
 * One section's folders as a tree, in the order given. A folder whose parent is not in the
 * list sits at the top, so a row can never vanish from the tree. Rows naming each other as
 * parents cannot loop: a node is placed once, by its own path.
 */
export function buildFolderTree(rows: readonly FolderPathRow[]): FolderNode[] {
  const nodes = new Map<string, FolderNode>();
  for (const r of rows) {
    const path = childPath(r.parent_path, r.name);
    nodes.set(path, { id: r.id, name: r.name, path, children: [] });
  }
  const roots: FolderNode[] = [];
  for (const r of rows) {
    const node = nodes.get(childPath(r.parent_path, r.name));
    if (!node || node.id !== r.id) continue;
    const parent = r.parent_path === '/' ? undefined : nodes.get(r.parent_path);
    (parent ? parent.children : roots).push(node);
  }
  return roots;
}

export type ExplorerLayout = 'phone' | 'mid' | 'wide';

/**
 * Measured on the explorer itself, not the window: the portal's section rail takes its share
 * first. Not measured yet (0) is the desktop.
 */
export function layoutFor(width: number): ExplorerLayout {
  if (width <= 0 || width >= 960) return 'wide';
  return width < 600 ? 'phone' : 'mid';
}

const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;

/** How the uploads stand, in one line, and how far along they are. */
export function uploadSummary(queue: readonly UploadItem[]): { text: string; busy: boolean; percent: number } {
  const done = queue.filter((i) => i.status === 'done').length;
  const failed = queue.filter((i) => i.status === 'error').length;
  const finished = done + failed;
  const percent = queue.length === 0 ? 0 : Math.round((finished / queue.length) * 100);
  if (finished < queue.length) return { text: `Uploading ${finished + 1} of ${queue.length}`, busy: true, percent };
  if (failed === 0) return { text: `${files(done)} uploaded`, busy: false, percent };
  return { text: done === 0 ? `${files(failed)} not uploaded` : `${files(done)} uploaded, ${failed} not uploaded`, busy: false, percent };
}
