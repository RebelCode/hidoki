// The product's names from before the rename to Hidoki. Nothing else in the server spells them; each
// is read only so installs, apps and data from then keep working.

// Shipped iOS, Mac, desktop and Android apps send it as X-Requested-With on cookie-authenticated writes.
export const LEGACY_CSRF_VALUE = 'filo';
// Env files on live installs still set these; a HIDOKI_ twin wins when both are set.
export const LEGACY_ENV_PREFIX = 'FILO_';
// Data dirs from before the rename hold this file; it's opened in place when hidoki.db is absent.
export const LEGACY_DB_FILE = 'filo.db';
// Browsers signed in before the rename hold these cookies; they're read, then re-issued under the new names.
export const LEGACY_SESSION_COOKIE = 'filo_session';
export const LEGACY_DEVICE_COOKIE = 'filo_device';
// Receivers written before the rename read these; legacy outgoing webhooks send them alongside the new ones.
export const LEGACY_WEBHOOK_EVENT_HEADER = 'x-filo-event';
export const LEGACY_WEBHOOK_SIGNATURE_HEADER = 'x-filo-signature';
// Workspace exports written before the rename carry this format tag.
export const LEGACY_EXPORT_FORMAT = 'filo-workspace-export';
// Twist sync map rows written before the rename carry this origin.
export const LEGACY_TWIST_ORIGIN = 'filo';
// Twist posts sent before the rename start with "<name> via Filo:", so sync still strips that prefix.
export const LEGACY_PRODUCT_NAME = 'Filo';
