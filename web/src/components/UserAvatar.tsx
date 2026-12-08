import type { User } from '@shared/types';

export function userInitials(u: Pick<User, 'name' | 'email'> | null | undefined): string {
  const parts = (u?.name || u?.email || '').trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}

/** The signed-in person's photo, or their initials when they haven't added one. */
export function UserAvatar({ user, size = 36, src }: { user: Pick<User, 'name' | 'email' | 'avatarUrl'> | null | undefined; size?: number; src?: string | null }) {
  const url = src !== undefined ? src : user?.avatarUrl;
  const style = { width: size, height: size, fontSize: Math.round(size * 0.39) };
  return url
    ? <img className="account__initials account__photo" src={url} alt="" style={style} draggable={false} />
    : <span className="account__initials" style={style}>{userInitials(user)}</span>;
}
