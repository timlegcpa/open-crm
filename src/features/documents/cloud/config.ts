/**
 * Which cloud pickers this build offers. All four values ship to the browser by design: a
 * Dropbox app key, a Google API key, an OAuth web client id and a Cloud project number are
 * public identifiers, held to your site by the provider's own settings (docs/configuration.md).
 * A provider with a value missing is not offered, and nothing of its is loaded.
 *
 * Read when asked, not when the module loads, so a test can set them.
 */
export interface GoogleKeys {
  apiKey: string;
  clientId: string;
  /** The Cloud project number, which the picker calls the app id. */
  appId: string;
}

const value = (raw: unknown): string => (typeof raw === 'string' ? raw.trim() : '');

export function dropboxKey(): string | null {
  return value(import.meta.env.VITE_DROPBOX_APP_KEY) || null;
}

/** All three, or null: the picker works with nothing less. */
export function googleKeys(): GoogleKeys | null {
  const apiKey = value(import.meta.env.VITE_GOOGLE_PICKER_API_KEY);
  const clientId = value(import.meta.env.VITE_GOOGLE_OAUTH_CLIENT_ID);
  const appId = value(import.meta.env.VITE_GOOGLE_PROJECT_NUMBER);
  return apiKey && clientId && appId ? { apiKey, clientId, appId } : null;
}
