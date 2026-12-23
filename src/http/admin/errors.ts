/**
 * The administration failure shared by core and extension admin routes.
 *
 * Its definition lives with the extension admin host contract so extensions
 * can raise the same public 4xx envelope without importing HTTP internals.
 */
export { AdminHttpError } from '../../extension/admin.ts';
