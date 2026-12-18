/**
 * The core-side spelling of the pure avatar contract.
 *
 * The definitions live in `src/extension/avatar.ts` so an extension can import
 * them through `src/extension/interface.ts` without reaching into the core.
 * Core modules and existing tests keep importing them from here.
 */
export {
  AVATAR_MAX_BYTES,
  RESPONSE_TRUNCATED_HEADER,
  avatarExtensionFor,
  inspectAvatarImage,
} from '../extension/avatar.ts';
export type {
  AvatarExtension,
  AvatarInspection,
  AvatarMediaType,
  InspectedAvatar,
} from '../extension/avatar.ts';
