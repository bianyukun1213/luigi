import { renderTemplate } from '../../template-engine.ts';
import { adminClientModuleHref, adminPageShell } from '../shell.ts';

/**
 * The Eta document shell for the Tasks browser client.
 *
 * The server renders only navigation, the sign-in cookie stays HttpOnly and
 * the native module reads and controls the scheduled tasks through the admin
 * JSON API.
 */
export function renderTasksShell(adminRoot = '/admin'): string {
  return renderTemplate('admin/tasks-shell', {
    ...adminPageShell({
      title: 'Scheduled tasks',
      adminRoot,
      activeTab: 'tasks',
      clientModule: adminClientModuleHref('tasks', adminRoot),
    }),
  });
}
