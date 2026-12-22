import { googleKeys } from './config';
import { CloudFileError, GOOGLE_PICKABLE_TYPES, googleExportType, nameWithExtension, NOT_DOWNLOADED, type PickRun, readCapped, TOO_LARGE, typeFromName, UNSUPPORTED } from './files';
import { loadScript } from './loadScript';
import { ALLOWED_TYPES, MAX_FILE_SIZE } from '../lib/documentNames';

/**
 * Google Drive through Google's own picker: the client signs in in Google's window and
 * grants `drive.file`, which reaches only the files they pick here. Every pick asks Google
 * for a new token, held only while its files download: one kept for its hour would outlive
 * a portal sign-out, and the next client in the same tab would browse the first one's Drive.
 *
 * Google draws the picker over the page, outside React, with that token live, so it is closed
 * when the account signs out or the page is left. A sign-out also revokes the token. A normal
 * end does not: Google's revoke withdraws the client's approval itself, not just the token,
 * and they would have to approve access again at every pick.
 */
const SIGN_IN = 'https://accounts.google.com/gsi/client';
const PICKER = 'https://apis.google.com/js/api.js';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';

export interface GooglePick {
  id: string;
  name: string;
  mimeType: string;
}

interface TokenResponse {
  access_token?: string;
  error?: string;
}

interface PickerBuilder {
  addView(view: unknown): PickerBuilder;
  enableFeature(feature: string): PickerBuilder;
  setOAuthToken(token: string): PickerBuilder;
  setDeveloperKey(key: string): PickerBuilder;
  setAppId(appId: string): PickerBuilder;
  setOrigin(origin: string): PickerBuilder;
  setCallback(callback: (data: Record<string, unknown>) => void): PickerBuilder;
  build(): { setVisible(visible: boolean): void; dispose(): void };
}

interface DocsView {
  setMode(mode: string): DocsView;
  setMimeTypes(types: string): DocsView;
  setIncludeFolders(include: boolean): DocsView;
  setSelectFolderEnabled(enabled: boolean): DocsView;
}

interface GoogleWindow {
  google?: {
    accounts?: {
      oauth2: {
        initTokenClient(config: {
          client_id: string;
          scope: string;
          include_granted_scopes: boolean;
          prompt: string;
          callback: (response: TokenResponse) => void;
          error_callback: (error: { type: string }) => void;
        }): { requestAccessToken(): void };
        revoke(token: string, done: () => void): void;
        hasGrantedAllScopes(response: TokenResponse, scope: string): boolean;
      };
    };
    picker?: {
      PickerBuilder: new () => PickerBuilder;
      DocsView: new (viewId: string) => DocsView;
      ViewId: { DOCS: string };
      DocsViewMode: { LIST: string };
      Feature: { MULTISELECT_ENABLED: string };
      Action: { PICKED: string; CANCEL: string };
      Response: { ACTION: string; DOCUMENTS: string };
      Document: { ID: string; NAME: string; MIME_TYPE: string };
    };
  };
  gapi?: { load(name: string, options: { callback: () => void; onerror: () => void }): void };
}

const win = () => window as unknown as GoogleWindow;

export const googleReady = (): boolean =>
  typeof win().google?.picker?.PickerBuilder === 'function' && typeof win().google?.accounts?.oauth2?.initTokenClient === 'function';

export async function loadGoogle(): Promise<void> {
  const picker = async () => {
    await loadScript(PICKER);
    await new Promise<void>((resolve, reject) => {
      win().gapi!.load('picker', { callback: resolve, onerror: () => reject(new Error('the picker did not load')) });
    });
  };
  await Promise.all([loadScript(SIGN_IN), picker()]);
}

const NOT_SIGNED_IN = 'Google did not sign you in. Try again.';

/**
 * A token, or null when the client closed Google's window or the picking was ended. From the
 * moment it arrives until the run is over, a sign-out revokes it; one that arrives after a
 * sign-out is revoked at once.
 */
function requestToken(clientId: string, { signIn, choosing, over }: PickRun): Promise<string | null> {
  const { oauth2 } = win().google!.accounts!;
  return new Promise((resolve, reject) => {
    choosing.addEventListener('abort', () => resolve(null), { once: true });
    oauth2
      .initTokenClient({
        client_id: clientId,
        scope: SCOPE,
        // Only drive.file, never a wider scope this client id was granted elsewhere.
        include_granted_scopes: false,
        // Always ask which account: a shared browser may still be signed in as someone else.
        prompt: 'select_account',
        callback: (response) => {
          const token = response.access_token;
          if (token) {
            const revoke = () => oauth2.revoke(token, () => undefined);
            if (signIn.aborted) revoke();
            else signIn.addEventListener('abort', revoke, { once: true, signal: over });
          }
          if (response.error === 'access_denied') resolve(null);
          else if (response.error || !token) reject(new CloudFileError(NOT_SIGNED_IN));
          else if (!oauth2.hasGrantedAllScopes(response, SCOPE)) reject(new CloudFileError('Google Drive access was not allowed, so your files could not be read.'));
          else resolve(token);
        },
        error_callback: (error) => {
          if (error.type === 'popup_closed') resolve(null);
          else if (error.type === 'popup_failed_to_open') reject(new CloudFileError('Your browser blocked the Google window. Allow pop-ups for this site and try again.'));
          else reject(new CloudFileError(NOT_SIGNED_IN));
        },
      })
      .requestAccessToken();
  });
}

function showPicker(token: string, keys: { apiKey: string; appId: string }, choosing: AbortSignal): Promise<GooglePick[]> {
  const picker = win().google!.picker!;
  return new Promise((resolve) => {
    // A list: drive.file does not reach the thumbnails a grid would show.
    const view = new picker.DocsView(picker.ViewId.DOCS)
      .setMode(picker.DocsViewMode.LIST)
      .setMimeTypes(GOOGLE_PICKABLE_TYPES.join(','))
      .setIncludeFolders(true)
      .setSelectFolderEnabled(false);
    const dialog = new picker.PickerBuilder()
      .addView(view)
      .enableFeature(picker.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(token)
      .setDeveloperKey(keys.apiKey)
      .setAppId(keys.appId)
      .setOrigin(window.location.origin)
      .setCallback((data) => {
        const action = data[picker.Response.ACTION];
        if (action !== picker.Action.PICKED && action !== picker.Action.CANCEL) return;
        choosing.removeEventListener('abort', close);
        dialog.dispose();
        const picked = (action === picker.Action.PICKED ? data[picker.Response.DOCUMENTS] : []) as Record<string, string>[];
        resolve(picked.map((d) => ({ id: d[picker.Document.ID], name: d[picker.Document.NAME], mimeType: d[picker.Document.MIME_TYPE] })));
      })
      .build();
    const close = () => {
      dialog.setVisible(false);
      dialog.dispose();
      resolve([]);
    };
    choosing.addEventListener('abort', close, { once: true });
    dialog.setVisible(true);
  });
}

/** Signs in and shows the picker. No picks when the client closed either window, or the picking was ended. */
export async function chooseFromGoogle(run: PickRun): Promise<{ token: string; picks: GooglePick[] }> {
  const keys = googleKeys();
  if (!keys) throw new Error('Google Drive is not set up');
  const token = await requestToken(keys.clientId, run);
  if (!token || run.choosing.aborted) return { token: '', picks: [] };
  return { token, picks: await showPicker(token, keys, run.choosing) };
}

async function drive(path: string, token: string, signal: AbortSignal): Promise<Response> {
  const response = await fetch(`${DRIVE_FILES}/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal,
  });
  if (!response.ok) throw new CloudFileError(NOT_DOWNLOADED);
  return response;
}

/** One picked file, as a File of an accepted type. Google's own files are exported. */
export async function downloadFromGoogle(token: string, pick: GooglePick, signal: AbortSignal): Promise<File> {
  const id = encodeURIComponent(pick.id);
  const exported = googleExportType(pick.mimeType);
  if (exported) {
    const response = await drive(`${id}/export?mimeType=${encodeURIComponent(exported)}`, token, signal);
    return new File([await readCapped(response, signal)], nameWithExtension(pick.name, exported), { type: exported });
  }
  const type = ALLOWED_TYPES.includes(pick.mimeType) ? pick.mimeType : typeFromName(pick.name);
  if (!type) throw new CloudFileError(UNSUPPORTED);
  // The size first, so a large file is never fetched; readCapped still stops one whose size was missing or wrong.
  const meta = (await (await drive(`${id}?fields=size&supportsAllDrives=true`, token, signal)).json()) as { size?: string };
  if (Number(meta.size) > MAX_FILE_SIZE) throw new CloudFileError(TOO_LARGE);
  const response = await drive(`${id}?alt=media&supportsAllDrives=true`, token, signal);
  return new File([await readCapped(response, signal)], nameWithExtension(pick.name, type), { type });
}
