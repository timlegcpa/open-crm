import { describe, expect, it } from 'vitest';
import { buildFolderTree, HOME, layoutFor, placeName, sameLocation, trail, uploadSummary, type FolderNode } from '../portal/explorerModel';
import type { UploadItem, UploadStatus } from '../portal/types';

const row = (parent_path: string, name: string) => ({ id: `${parent_path}${name}`, parent_path, name });
const names = (nodes: FolderNode[]): unknown[] => nodes.map((n) => (n.children.length ? [n.name, names(n.children)] : n.name));

describe('buildFolderTree', () => {
  it('nests by path, whatever order the rows come in', () => {
    expect(names(buildFolderTree([row('/a/b/', 'c'), row('/a/', 'b'), row('/', 'a'), row('/', 'z')]))).toEqual([['a', [['b', ['c']]]], 'z']);
  });
  it('keeps a folder whose parent is missing, at the top', () => {
    expect(names(buildFolderTree([row('/gone/', 'orphan'), row('/', 'a')]))).toEqual(['orphan', 'a']);
  });
});

describe('where the client is', () => {
  it('trail and names, from the top down', () => {
    const deep = { group: 'client' as const, path: '/a/b/' };
    expect(trail(deep).map(placeName)).toEqual(['All documents', 'Your uploads', 'a', 'b']);
    expect(trail(HOME)).toEqual([HOME]);
    expect(sameLocation(trail(deep)[2], { group: 'client', path: '/a/' })).toBe(true);
    expect(sameLocation({ group: 'owner', path: '/' }, { group: 'client', path: '/' })).toBe(false);
    expect(sameLocation(HOME, { group: 'owner', path: '/' })).toBe(false);
  });
  it('lays out by the space it has; unmeasured is the desktop', () => {
    expect([0, 375, 599, 600, 959, 960].map(layoutFor)).toEqual(['wide', 'phone', 'phone', 'mid', 'mid', 'wide']);
  });
});

describe('uploadSummary', () => {
  const queue = (...statuses: UploadStatus[]) => statuses.map((status) => ({ status }) as UploadItem);
  it('never calls it uploaded while one is going or one failed', () => {
    expect(uploadSummary(queue('done', 'uploading', 'pending', 'pending'))).toEqual({ text: 'Uploading 2 of 4', busy: true, percent: 25 });
    expect(uploadSummary(queue('done'))).toEqual({ text: '1 file uploaded', busy: false, percent: 100 });
    expect(uploadSummary(queue('done', 'done', 'error')).text).toBe('2 files uploaded, 1 not uploaded');
    expect(uploadSummary(queue('error')).text).toBe('1 file not uploaded');
  });
});
