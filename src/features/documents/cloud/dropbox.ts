import { dropboxKey } from './config';
import { CloudFileError, NOT_DOWNLOADED, PICKABLE_EXTENSIONS, type PickRun, readCapped, TOO_LARGE, typeFromName, UNSUPPORTED } from './files';
import { loadScript } from './loadScript';
import { MAX_FILE_SIZE } from '../lib/documentNames';

/**
 * The Dropbox Chooser: the client picks in Dropbox's own window, and the browser downloads
 * the files from the short-lived links it gives back. No token for the client's Dropbox
 * reaches this app.
 */
const SDK = 'https://www.dropbox.com/static/api/2/dropins.js';

export interface DropboxPick {
  name: string;
  link: string;
  bytes: number;
}

interface DropboxSdk {
  choose(options: {
    success: (files: DropboxPick[]) => void;
    cancel: () => void;
    linkType: 'direct';
    multiselect: boolean;
    extensions: string[];
    folderselect: boolean;
    sizeLimit: number;
  }): void;
}

const sdk = () => (window as unknown as { Dropbox?: DropboxSdk }).Dropbox;

export const dropboxReady = (): boolean => typeof sdk()?.choose === 'function';

export function loadDropbox(): Promise<void> {
  return loadScript(SDK, { id: 'dropboxjs', 'data-app-key': dropboxKey() ?? '' });
}

/**
 * Opens Dropbox's window. An empty list when the client closed it, or when `choosing` ended
 * first: the page cannot close Dropbox's window, so what it sends after that is ignored.
 */
export function chooseFromDropbox({ choosing }: PickRun): Promise<DropboxPick[]> {
  return new Promise((resolve) => {
    choosing.addEventListener('abort', () => resolve([]), { once: true });
    sdk()!.choose({
      success: resolve,
      cancel: () => resolve([]),
      linkType: 'direct',
      multiselect: true,
      extensions: PICKABLE_EXTENSIONS,
      folderselect: false,
      sizeLimit: MAX_FILE_SIZE,
    });
  });
}

/** Only Dropbox's own download hosts: a link to anywhere else is never fetched. */
export function isDropboxDownload(link: string): boolean {
  try {
    const url = new URL(link);
    return url.protocol === 'https:' && url.hostname.endsWith('.dropboxusercontent.com');
  } catch {
    return false;
  }
}

export async function downloadFromDropbox(pick: DropboxPick, signal: AbortSignal): Promise<File> {
  const type = typeFromName(pick.name);
  if (!type) throw new CloudFileError(UNSUPPORTED);
  if (pick.bytes > MAX_FILE_SIZE) throw new CloudFileError(TOO_LARGE);
  if (!isDropboxDownload(pick.link)) throw new CloudFileError(NOT_DOWNLOADED);
  const response = await fetch(pick.link, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
  if (!response.ok) throw new CloudFileError(NOT_DOWNLOADED);
  return new File([await readCapped(response, signal)], pick.name, { type });
}
