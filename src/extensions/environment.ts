/**
 * The environment variable naming a configured extension's OAuth application
 * client secret (ADR-0028): the extension id uppercased, with every character
 * outside A-Z and 0-9 replaced by `_`.
 */
export function extensionClientSecretEnvName(extensionId: string): string {
  return `LUIGI_${extensionId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_CLIENT_SECRET`;
}
